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
mkdirSync(receiptsDir);
mkdirSync(projectsDir);

const projectA = join(projectsDir, "合成 项目甲");
const projectB = join(projectsDir, "合成 项目乙");
for (const project of [projectA, projectB]) {
  mkdirSync(project);
  writeFileSync(join(project, ".gitignore"), ".pm/\n", { flag: "wx" });
}

const nestedIndexPath = join(receiptsDir, "nested-commands.json");
const nestedCommands = [];
let commandSequence = 0;
let batchSequence = 0;

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of REMOVED_ENV_KEYS) delete env[key];
  return env;
}

function safeLabel(value) {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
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
        },
        commands: nestedCommands,
      },
      null,
      2,
    )}\n`,
  );
}

function runCli(label, args, expectation) {
  commandSequence += 1;
  const receiptBase = `${String(commandSequence).padStart(3, "0")}-${safeLabel(label)}`;
  const started = performance.now();
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: bundle,
    env: cleanEnvironment(),
    encoding: "buffer",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const durationMs = performance.now() - started;
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0);
  const stdoutPath = join(receiptsDir, `${receiptBase}.stdout.bin`);
  const stderrPath = join(receiptsDir, `${receiptBase}.stderr.bin`);
  const receiptPath = join(receiptsDir, `${receiptBase}.json`);
  writeFileSync(stdoutPath, stdout);
  writeFileSync(stderrPath, stderr);

  const record = {
    sequence: commandSequence,
    label,
    classification: expectation.kind,
    expectedExit: expectation.exit,
    expectedErrorCode: expectation.errorCode ?? null,
    binary: process.execPath,
    args: [cliPath, ...args],
    cwd: bundle,
    measuredVersion: process.version,
    timeoutMs: 120_000,
    durationMs,
    exit: result.status,
    signal: result.signal ?? null,
    error: result.error
      ? {
          name: result.error.name,
          code: result.error.code ?? null,
          message: result.error.message,
        }
      : null,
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
  return { result, stdout, stderr, record };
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

function writeBatch(project, label, expectedRevision, changes) {
  batchSequence += 1;
  const batchDir = join(project, ".pm", "journey-batches");
  mkdirSync(batchDir, { recursive: true });
  const path = join(
    batchDir,
    `${String(batchSequence).padStart(3, "0")}-${safeLabel(label)}.json`,
  );
  const batch = {
    expectedRevision,
    actor: `${SYNTHETIC} independent-tester`,
    reason: `${SYNTHETIC} ${label}`,
    changes,
  };
  writeFileSync(path, `${JSON.stringify(batch, null, 2)}\n`, { flag: "wx" });
  return path;
}

function applyOk(project, label, expectedRevision, changes) {
  const file = writeBatch(project, label, expectedRevision, changes);
  return cliOk(label, ["apply", "--project", project, "--file", file]);
}

function applyReject(project, label, expectedRevision, changes, errorCode) {
  const file = writeBatch(project, label, expectedRevision, changes);
  return cliReject(
    label,
    ["apply", "--project", project, "--file", file],
    errorCode,
  );
}

function info(project, label) {
  return cliOk(label, ["info", "--project", project]);
}

function progress(project, root, label) {
  const args = ["progress", "--project", project];
  if (root !== null) args.push("--root", root);
  return cliOk(label, args);
}

function flattenTree(nodes) {
  const result = [];
  function visit(node) {
    result.push(node);
    for (const child of node.children) visit(child);
  }
  for (const node of nodes) visit(node);
  return result;
}

persistNestedIndex();

test("T019 packaged skill journey — SYNTHETIC TEST ONLY", async (t) => {
  let revisionA = null;
  let revisionB = null;
  let identityA = null;
  let identityB = null;
  const originalUserText = `  ${SYNTHETIC} 用户原话：需要先逐项确认，再形成计划。  `;
  const longFact = `${SYNTHETIC} ${"长事实片段".repeat(70)}`;

  await t.test("help and uninitialized queries do not create databases", () => {
    assert.notEqual(resolve(projectA), bundle);
    assert.notEqual(resolve(projectB), bundle);
    assert.equal(relative(projectA, bundle).startsWith(`..${sep}`), true);
    assert.equal(relative(projectB, bundle).startsWith(`..${sep}`), true);

    const help = cliOk("help", ["--help"]);
    assert.match(help.usage, /project-cli\.js/);
    for (const [project, label] of [
      [projectA, "A"],
      [projectB, "B"],
    ]) {
      cliReject(`info-uninitialized-${label}`, ["info", "--project", project], "NOT_INITIALIZED");
      assert.equal(existsSync(join(project, ".pm", "project.sqlite")), false);
      assert.equal(existsSync(join(project, ".gitignore")), true);
    }
  });

  await t.test("initialization is isolated, persistent, and repeat-safe", () => {
    const initializedA = cliOk("init-A", [
      "init",
      "--project",
      projectA,
      "--name",
      `${SYNTHETIC} 合成项目甲`,
      "--objective",
      `${SYNTHETIC} 验证需求到进度的完整合成流程`,
    ]);
    const initializedB = cliOk("init-B", [
      "init",
      "--project",
      projectB,
      "--name",
      `${SYNTHETIC} 合成项目乙`,
      "--objective",
      `${SYNTHETIC} 验证空范围、缺权重和取消冲突`,
    ]);
    identityA = initializedA.id;
    identityB = initializedB.id;
    revisionA = initializedA.revision;
    revisionB = initializedB.revision;
    assert.equal(revisionA, 1);
    assert.equal(revisionB, 1);
    assert.notEqual(identityA, identityB);
    assert.notEqual(initializedA.dbPath, initializedB.dbPath);

    cliReject(
      "repeat-init-A",
      [
        "init",
        "--project",
        projectA,
        "--name",
        `${SYNTHETIC} 不应覆盖`,
        "--objective",
        `${SYNTHETIC} 不应覆盖`,
      ],
      "ALREADY_INITIALIZED",
    );
    const reopenedA = info(projectA, "reopen-info-A");
    const reopenedB = info(projectB, "reopen-info-B");
    assert.equal(reopenedA.id, identityA);
    assert.equal(reopenedB.id, identityB);
    assert.equal(reopenedA.revision, 1);
    assert.equal(reopenedA.name, `${SYNTHETIC} 合成项目甲`);
  });

  await t.test("raw sources, fact roles, ordered clarification, and question gates", () => {
    const result = applyOk(projectA, "sources-facts-questions", revisionA, [
      {
        op: "input.add",
        id: "U-REQ",
        kind: "user",
        text: originalUserText,
        source: `${SYNTHETIC} synthetic conversation turn 1`,
      },
      {
        op: "input.add",
        id: "O-ENV",
        kind: "observation",
        text: `${SYNTHETIC} 合成工具观察`,
        source: `${SYNTHETIC} synthetic tool receipt`,
      },
      {
        op: "fact.set",
        key: "A.long",
        value: longFact,
        certainty: "proposed",
        inputId: null,
      },
      {
        op: "fact.set",
        key: "F.confirmed",
        value: `${SYNTHETIC} 已确认事实`,
        certainty: "confirmed",
        inputId: "U-REQ",
      },
      {
        op: "fact.set",
        key: "F.observed",
        value: `${SYNTHETIC} 已观察事实`,
        certainty: "observed",
        inputId: "O-ENV",
      },
      {
        op: "question.add",
        id: "Q-001",
        text: `${SYNTHETIC} 先确认范围吗？`,
        inputId: "U-REQ",
      },
      {
        op: "question.add",
        id: "Q-002",
        text: `${SYNTHETIC} 再确认验收口径吗？`,
        inputId: "U-REQ",
      },
      {
        op: "node.add",
        id: "N-CLARIFY",
        title: `${SYNTHETIC} 澄清后启动`,
        category: "合成澄清",
        state: "blocked",
        acceptance: `${SYNTHETIC} 两个问题均有user来源回答`,
        inputId: "U-REQ",
        questionIds: ["Q-001", "Q-002"],
      },
    ]);
    revisionA = result.revision;
    assert.equal(revisionA, 2);
    assert.equal(result.applied, 8);

    const raw = cliOk("read-raw-input", ["input", "--project", projectA, "--id", "U-REQ"]);
    assert.equal(raw.text, originalUserText);
    assert.equal(raw.kind, "user");

    const first = cliOk("next-first-question", ["next", "--project", projectA]);
    assert.equal(first.id, "Q-001");

    applyReject(
      projectA,
      "reject-observation-answer",
      revisionA,
      [
        {
          op: "question.answer",
          id: "Q-001",
          answerInputId: "O-ENV",
          decision: `${SYNTHETIC} observation must not confirm`,
        },
      ],
      "INVALID_STATE",
    );
    assert.equal(info(projectA, "after-rejected-answer").revision, revisionA);
    assert.equal(cliOk("next-still-first", ["next", "--project", projectA]).id, "Q-001");

    applyReject(
      projectA,
      "reject-start-with-open-questions",
      revisionA,
      [{ op: "node.update", id: "N-CLARIFY", patch: { state: "in_progress" } }],
      "INVALID_STATE",
    );
    assert.equal(info(projectA, "after-open-question-gate").revision, revisionA);

    let applied = applyOk(projectA, "answer-first-question", revisionA, [
      {
        op: "input.add",
        id: "U-A1",
        kind: "user",
        text: `${SYNTHETIC} 允许该合成范围`,
        source: `${SYNTHETIC} synthetic conversation turn 2`,
      },
      {
        op: "question.answer",
        id: "Q-001",
        answerInputId: "U-A1",
        decision: `${SYNTHETIC} 采用该合成范围`,
      },
    ]);
    revisionA = applied.revision;
    assert.equal(cliOk("next-second-question", ["next", "--project", projectA]).id, "Q-002");

    applied = applyOk(projectA, "answer-second-and-start", revisionA, [
      {
        op: "input.add",
        id: "U-A2",
        kind: "user",
        text: `${SYNTHETIC} 允许该合成验收口径`,
        source: `${SYNTHETIC} synthetic conversation turn 3`,
      },
      {
        op: "question.answer",
        id: "Q-002",
        answerInputId: "U-A2",
        decision: `${SYNTHETIC} 采用该合成验收口径`,
      },
      { op: "node.update", id: "N-CLARIFY", patch: { state: "in_progress" } },
    ]);
    revisionA = applied.revision;
    assert.equal(revisionA, 4);
    assert.equal(cliOk("next-none", ["next", "--project", projectA]), null);
  });

  await t.test("classified tree and acceptance/evidence gates", () => {
    const added = applyOk(projectA, "add-classified-plan", revisionA, [
      {
        op: "node.add",
        id: "P-ROOT",
        title: `${SYNTHETIC} 合成交付范围`,
        category: "合成交付",
        state: "planned",
        acceptance: `${SYNTHETIC} 全部未取消叶子完成`,
        inputId: "U-REQ",
      },
      {
        op: "node.add",
        id: "P-DONE2",
        parentId: "P-ROOT",
        title: `${SYNTHETIC} 两点叶子`,
        description: `${SYNTHETIC} 固定范围A`,
        category: "合成实现",
        state: "planned",
        acceptance: `${SYNTHETIC} 两点叶子验收通过`,
        inputId: "U-REQ",
      },
      {
        op: "node.add",
        id: "P-TODO3",
        parentId: "P-ROOT",
        title: `${SYNTHETIC} 三点叶子`,
        description: `${SYNTHETIC} 固定范围B`,
        category: "合成测试",
        state: "planned",
        acceptance: `${SYNTHETIC} 三点叶子验收通过`,
        inputId: "U-REQ",
      },
      {
        op: "node.add",
        id: "P-CANCEL",
        parentId: "P-ROOT",
        title: `${SYNTHETIC} 已明确取消叶子`,
        category: "合成取消",
        state: "cancelled",
        inputId: "U-REQ",
      },
      {
        op: "node.add",
        id: "P-UNRELATED",
        title: `${SYNTHETIC} 无关独立分支`,
        category: "合成隔离",
        state: "planned",
        inputId: "U-REQ",
      },
    ]);
    revisionA = added.revision;
    assert.equal(revisionA, 5);

    const localTree = cliOk("local-tree", ["tree", "--project", projectA, "--root", "P-ROOT"]);
    assert.equal(localTree.length, 1);
    assert.deepEqual(
      localTree[0].children.map((node) => node.id),
      ["P-CANCEL", "P-DONE2", "P-TODO3"],
    );
    assert.equal(flattenTree(localTree).some((node) => node.id === "P-UNRELATED"), false);

    applyReject(
      projectA,
      "reject-done-without-evidence",
      revisionA,
      [{ op: "node.update", id: "P-DONE2", patch: { state: "done" } }],
      "INVALID_STATE",
    );
    assert.equal(info(projectA, "after-missing-evidence-gate").revision, revisionA);

    const completed = applyOk(projectA, "complete-two-point-leaf", revisionA, [
      {
        op: "node.update",
        id: "P-DONE2",
        patch: {
          state: "done",
          evidence: `${SYNTHETIC} 独立验收证据 A`,
        },
      },
    ]);
    revisionA = completed.revision;
    assert.equal(revisionA, 6);

    applyReject(
      projectA,
      "reject-parent-done-with-unfinished-child",
      revisionA,
      [
        {
          op: "node.update",
          id: "P-ROOT",
          patch: { state: "done", evidence: `${SYNTHETIC} 过早父级证据` },
        },
      ],
      "INVALID_STATE",
    );
    const leaf = flattenTree(
      cliOk("verify-leaf-evidence", ["tree", "--project", projectA, "--root", "P-DONE2"]),
    )[0];
    assert.equal(leaf.state, "done");
    assert.equal(leaf.evidence, `${SYNTHETIC} 独立验收证据 A`);
  });

  await t.test("failed and stale batches roll back; successful batches increment once", () => {
    applyReject(
      projectA,
      "atomic-rollback",
      revisionA,
      [
        {
          op: "input.add",
          id: "U-ROLLBACK",
          kind: "user",
          text: `${SYNTHETIC} 此输入必须随失败回滚`,
          source: `${SYNTHETIC} rollback fixture`,
        },
        {
          op: "fact.set",
          key: "F.badObserved",
          value: `${SYNTHETIC} 错误来源`,
          certainty: "observed",
          inputId: "U-ROLLBACK",
        },
      ],
      "INVALID_STATE",
    );
    cliReject("rolled-back-input-not-found", ["input", "--project", projectA, "--id", "U-ROLLBACK"], "NOT_FOUND");
    assert.equal(info(projectA, "after-atomic-rollback").revision, revisionA);

    applyReject(
      projectA,
      "stale-batch",
      revisionA - 1,
      [
        {
          op: "input.add",
          id: "U-STALE",
          kind: "user",
          text: `${SYNTHETIC} stale input`,
          source: `${SYNTHETIC} stale fixture`,
        },
      ],
      "STALE_REVISION",
    );
    cliReject("stale-input-not-found", ["input", "--project", projectA, "--id", "U-STALE"], "NOT_FOUND");
    assert.equal(info(projectA, "after-stale-rejection").revision, revisionA);
  });

  await t.test("workload proposals require leaf scope and explicit synthetic user confirmation", () => {
    applyReject(
      projectA,
      "reject-parent-workload",
      revisionA,
      [
        {
          op: "workload.propose",
          id: "W-PARENT",
          nodeId: "P-ROOT",
          points: 5,
          rationale: `${SYNTHETIC} parent must not be weighted`,
        },
      ],
      "INVALID_STATE",
    );
    assert.equal(info(projectA, "after-parent-workload-rejection").revision, revisionA);

    const proposed = applyOk(projectA, "propose-two-leaf-weights", revisionA, [
      {
        op: "workload.propose",
        id: "W-DONE2",
        nodeId: "P-DONE2",
        points: 2,
        rationale: `${SYNTHETIC} 相对工作量2点，不是工时`,
      },
      {
        op: "workload.propose",
        id: "W-TODO3",
        nodeId: "P-TODO3",
        points: 3,
        rationale: `${SYNTHETIC} 相对工作量3点，不是工时`,
      },
    ]);
    revisionA = proposed.revision;
    assert.equal(revisionA, 7);
    assert.equal(proposed.applied, 2);
    const beforeConfirm = cliOk("workload-before-confirm", ["workload", "--project", projectA, "--id", "P-DONE2"]);
    assert.equal(beforeConfirm.proposal.id, "W-DONE2");
    assert.equal(beforeConfirm.proposal.state, "proposed");
    assert.equal(beforeConfirm.effectivePoints, null);

    applyReject(
      projectA,
      "reject-observation-weight-confirmation",
      revisionA,
      [{ op: "workload.confirm", id: "W-DONE2", inputId: "O-ENV" }],
      "INVALID_STATE",
    );
    assert.equal(info(projectA, "after-weight-role-rejection").revision, revisionA);

    const confirmed = applyOk(projectA, "confirm-two-leaf-weights", revisionA, [
      {
        op: "input.add",
        id: "U-WEIGHTS",
        kind: "user",
        text: `${SYNTHETIC} 明确确认W-DONE2为2点、W-TODO3为3点`,
        source: `${SYNTHETIC} synthetic workload approval`,
      },
      { op: "workload.confirm", id: "W-DONE2", inputId: "U-WEIGHTS" },
      { op: "workload.confirm", id: "W-TODO3", inputId: "U-WEIGHTS" },
    ]);
    revisionA = confirmed.revision;
    assert.equal(revisionA, 8);
    const afterConfirm = cliOk("workload-after-confirm", ["workload", "--project", projectA, "--id", "P-DONE2"]);
    assert.equal(afterConfirm.confirmed.id, "W-DONE2");
    assert.equal(afterConfirm.effectivePoints, 2);
  });

  await t.test("fixture progress is exactly 2/5/40 then 5/5/100", () => {
    let metric = progress(projectA, "P-ROOT", "progress-forty-percent");
    assert.equal(metric.status, "ready");
    assert.equal(metric.totalPoints, 5);
    assert.equal(metric.completedPoints, 2);
    assert.equal(metric.percentage, 40);
    assert.deepEqual(metric.cancelledLeafIds, ["P-CANCEL"]);
    assert.equal(metric.knownCompletedPoints, 2);

    const completed = applyOk(projectA, "complete-three-point-leaf", revisionA, [
      {
        op: "node.update",
        id: "P-TODO3",
        patch: {
          state: "done",
          evidence: `${SYNTHETIC} 独立验收证据 B`,
        },
      },
    ]);
    revisionA = completed.revision;
    assert.equal(revisionA, 9);
    metric = progress(projectA, "P-ROOT", "progress-one-hundred-percent");
    assert.equal(metric.status, "ready");
    assert.equal(metric.totalPoints, 5);
    assert.equal(metric.completedPoints, 5);
    assert.equal(metric.percentage, 100);

    const parentDone = applyOk(projectA, "complete-parent-after-descendants", revisionA, [
      {
        op: "node.update",
        id: "P-ROOT",
        patch: {
          state: "done",
          evidence: `${SYNTHETIC} 仅表示已登记合成范围完成`,
        },
      },
    ]);
    revisionA = parentDone.revision;
    assert.equal(revisionA, 10);
  });

  await t.test("empty, missing, cancelled, and cancelled-ancestor conflict remain diagnostic", () => {
    let metric = progress(projectB, null, "B-empty-project-progress");
    assert.equal(metric.status, "empty");
    assert.equal(metric.totalPoints, 0);
    assert.equal(metric.completedPoints, 0);
    assert.equal(metric.percentage, null);

    const added = applyOk(projectB, "B-add-diagnostic-scopes", revisionB, [
      {
        op: "node.add",
        id: "B-ROOT",
        title: `${SYNTHETIC} 缺权重范围`,
        category: "合成诊断",
        state: "planned",
      },
      {
        op: "node.add",
        id: "B-MISSING",
        parentId: "B-ROOT",
        title: `${SYNTHETIC} 未确认权重叶子`,
        state: "planned",
        acceptance: `${SYNTHETIC} 未完成`,
      },
      {
        op: "node.add",
        id: "B-CANCEL",
        parentId: "B-ROOT",
        title: `${SYNTHETIC} 直接取消叶子`,
        state: "cancelled",
      },
      {
        op: "node.add",
        id: "B-EMPTY",
        title: `${SYNTHETIC} 全取消范围`,
        category: "合成诊断",
        state: "planned",
      },
      {
        op: "node.add",
        id: "B-ONLY-CANCEL",
        parentId: "B-EMPTY",
        title: `${SYNTHETIC} 唯一取消叶子`,
        state: "cancelled",
      },
    ]);
    revisionB = added.revision;
    assert.equal(revisionB, 2);

    metric = progress(projectB, "B-ROOT", "B-missing-weight-progress");
    assert.equal(metric.status, "missing_weights");
    assert.equal(metric.totalPoints, null);
    assert.equal(metric.completedPoints, null);
    assert.equal(metric.percentage, null);
    assert.deepEqual(metric.missingWeightIds, ["B-MISSING"]);
    assert.deepEqual(metric.cancelledLeafIds, ["B-CANCEL"]);

    const empty = progress(projectB, "B-EMPTY", "B-all-cancelled-progress");
    assert.equal(empty.status, "empty");
    assert.equal(empty.percentage, null);
    assert.deepEqual(empty.cancelledLeafIds, ["B-ONLY-CANCEL"]);

    const cancelledAncestor = applyOk(projectB, "B-cancel-ancestor", revisionB, [
      { op: "node.update", id: "B-ROOT", patch: { state: "cancelled" } },
    ]);
    revisionB = cancelledAncestor.revision;
    assert.equal(revisionB, 3);
    metric = progress(projectB, "B-ROOT", "B-scope-conflict-progress");
    assert.equal(metric.status, "scope_conflict");
    assert.equal(metric.percentage, null);
    assert.deepEqual(metric.scopeConflictIds, ["B-MISSING"]);
    assert.deepEqual(metric.cancelledLeafIds, ["B-CANCEL"]);
  });

  await t.test("scope changes invalidate approvals and candidate/revoke lifecycles are conservative", () => {
    let updated = applyOk(projectA, "change-weighted-scope", revisionA, [
      {
        op: "node.update",
        id: "P-TODO3",
        patch: { description: `${SYNTHETIC} changed scope B` },
      },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 11);
    let workload = cliOk("workload-invalidated", ["workload", "--project", projectA, "--id", "P-TODO3"]);
    assert.equal(workload.proposal.id, "W-TODO3");
    assert.equal(workload.proposal.state, "invalidated");
    assert.equal(workload.proposal.closeReason, "scope_changed");
    assert.equal(workload.effectivePoints, null);
    assert.equal(progress(projectA, "P-ROOT", "progress-after-invalidation").status, "missing_weights");

    updated = applyOk(projectA, "restore-old-scope-text", revisionA, [
      { op: "node.update", id: "P-TODO3", patch: { description: `${SYNTHETIC} 固定范围B` } },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 12);
    workload = cliOk("workload-not-revived", ["workload", "--project", projectA, "--id", "P-TODO3"]);
    assert.equal(workload.effectivePoints, null);

    updated = applyOk(projectA, "replace-invalidated-weight", revisionA, [
      {
        op: "input.add",
        id: "U-RECONFIRM",
        kind: "user",
        text: `${SYNTHETIC} 明确确认替代候选W-TODO3-B为3点`,
        source: `${SYNTHETIC} synthetic replacement approval`,
      },
      {
        op: "workload.propose",
        id: "W-TODO3-B",
        nodeId: "P-TODO3",
        points: 3,
        rationale: `${SYNTHETIC} 恢复范围后重新估计`,
      },
      { op: "workload.confirm", id: "W-TODO3-B", inputId: "U-RECONFIRM" },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 13);
    assert.equal(cliOk("replacement-effective", ["workload", "--project", projectA, "--id", "P-TODO3"]).effectivePoints, 3);

    updated = applyOk(projectA, "add-new-pending-candidate", revisionA, [
      {
        op: "workload.propose",
        id: "W-TODO3-C",
        nodeId: "P-TODO3",
        points: 5,
        rationale: `${SYNTHETIC} 未确认的新候选不替代正式值`,
      },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 14);
    workload = cliOk("pending-does-not-displace", ["workload", "--project", projectA, "--id", "P-TODO3"]);
    assert.equal(workload.proposal.id, "W-TODO3-C");
    assert.equal(workload.proposal.state, "proposed");
    assert.equal(workload.confirmed.id, "W-TODO3-B");
    assert.equal(workload.effectivePoints, 3);

    updated = applyOk(projectA, "revoke-pending-candidate", revisionA, [
      {
        op: "input.add",
        id: "U-REVOKE-C",
        kind: "user",
        text: `${SYNTHETIC} 撤回未确认候选W-TODO3-C`,
        source: `${SYNTHETIC} synthetic pending revocation`,
      },
      {
        op: "workload.revoke",
        id: "W-TODO3-C",
        inputId: "U-REVOKE-C",
        reason: `${SYNTHETIC} 撤回未确认候选`,
      },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 15);
    assert.equal(cliOk("effective-survives-pending-revoke", ["workload", "--project", projectA, "--id", "P-TODO3"]).effectivePoints, 3);

    updated = applyOk(projectA, "revoke-effective-weight", revisionA, [
      {
        op: "input.add",
        id: "U-REVOKE-B",
        kind: "user",
        text: `${SYNTHETIC} 撤回正式候选W-TODO3-B`,
        source: `${SYNTHETIC} synthetic effective revocation`,
      },
      {
        op: "workload.revoke",
        id: "W-TODO3-B",
        inputId: "U-REVOKE-B",
        reason: `${SYNTHETIC} 撤回正式估计`,
      },
    ]);
    revisionA = updated.revision;
    assert.equal(revisionA, 16);
    assert.equal(cliOk("effective-removed-after-revoke", ["workload", "--project", projectA, "--id", "P-TODO3"]).effectivePoints, null);
  });

  await t.test("brief, input, local tree, and bounded history restore the evidence chain", () => {
    const briefOne = cliOk("brief-limit-one", ["brief", "--project", projectA, "--limit", "1"]);
    assert.equal(briefOne.truncated, true);
    assert.equal(briefOne.facts.length, 1);
    assert.equal(briefOne.nodes.length, 1);
    assert.equal(briefOne.project.revision, revisionA);

    const briefFullLimit = cliOk("brief-long-text-truncation", ["brief", "--project", projectA, "--limit", "50"]);
    assert.equal(briefFullLimit.truncated, true);
    const longEntry = briefFullLimit.facts.find((fact) => fact.key === "A.long");
    assert.ok(longEntry);
    assert.equal(longEntry.value.length, 240);

    const raw = cliOk("restore-complete-input", ["input", "--project", projectA, "--id", "U-REQ"]);
    assert.equal(raw.text, originalUserText);
    assert.ok(raw.text.length > briefFullLimit.facts[0].value.length || raw.text !== briefFullLimit.facts[0].value);

    const local = cliOk("restore-local-tree", ["tree", "--project", projectA, "--root", "P-ROOT"]);
    assert.deepEqual(flattenTree(local).map((node) => node.id), ["P-ROOT", "P-CANCEL", "P-DONE2", "P-TODO3"]);

    const firstHistory = cliOk("history-first-two", ["history", "--project", projectA, "--after", "0", "--limit", "2"]);
    assert.equal(firstHistory.length, 2);
    assert.deepEqual(firstHistory.map((event) => event.revision), [1, 2]);
    assert.equal(firstHistory[1].actor, `${SYNTHETIC} independent-tester`);
    assert.equal(firstHistory[1].reason, `${SYNTHETIC} sources-facts-questions`);
    assert.equal(firstHistory[1].changes[0].id, "U-REQ");

    const laterHistory = cliOk("history-bounded-later", ["history", "--project", projectA, "--after", "12", "--limit", "3"]);
    assert.equal(laterHistory.length, 3);
    assert.deepEqual(laterHistory.map((event) => event.revision), [13, 14, 15]);
  });

  await t.test("final fresh processes show durable project isolation", () => {
    const finalA = info(projectA, "final-info-A");
    const finalB = info(projectB, "final-info-B");
    assert.equal(finalA.id, identityA);
    assert.equal(finalB.id, identityB);
    assert.equal(finalA.revision, revisionA);
    assert.equal(finalB.revision, revisionB);
    assert.notEqual(finalA.revision, finalB.revision);
    cliReject("A-input-absent-from-B", ["input", "--project", projectB, "--id", "U-REQ"], "NOT_FOUND");

    const finalTreeA = cliOk("final-tree-A", ["tree", "--project", projectA, "--root", "P-ROOT"]);
    const finalTreeB = cliOk("final-tree-B", ["tree", "--project", projectB, "--root", "B-ROOT"]);
    assert.equal(finalTreeA[0].id, "P-ROOT");
    assert.equal(finalTreeB[0].id, "B-ROOT");
    assert.equal(progress(projectA, "P-ROOT", "final-progress-A").status, "missing_weights");
    assert.equal(progress(projectB, "B-ROOT", "final-progress-B").status, "scope_conflict");

    assert.equal(existsSync(join(projectA, ".pm", "project.sqlite")), true);
    assert.equal(existsSync(join(projectB, ".pm", "project.sqlite")), true);
    assert.equal(existsSync(nestedIndexPath), true);
    assert.ok(nestedCommands.length >= 50);
    assert.equal(dirname(projectA), projectsDir);
    assert.equal(dirname(projectB), projectsDir);
  });
});
