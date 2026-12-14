import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { deliveryReport } from "../src/delivery.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const cli = fileURLToPath(new URL("../src/delivery-cli.js", import.meta.url));

function fixture(t, prefix = "pm-delivery-") {
  const temporary = mkdtempSync(join(tmpdir(), prefix));
  const project = join(temporary, "project");
  mkdirSync(project);
  t.after(() => rmSync(temporary, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, { name: "交付测试", objective: "合成交付核验" });
  return { temporary, project };
}

function apply(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "delivery-test",
    reason: "准备交付测试数据",
    changes,
  });
}

// 只用于准备“执行器已实际运行”的核验记录（等同delivery.verify内部通道）。
function applyTrusted(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "delivery-test",
    reason: "准备执行器核验记录",
    changes,
  }, { trustedVerification: true });
}

function input(id, kind = "user") {
  return { op: "input.add", id, kind, text: `输入 ${id}`, source: "合成测试" };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `节点 ${id}`,
    state: "planned",
    acceptance: "验收条件",
    ...overrides,
  };
}

function constraint(id, overrides = {}) {
  return {
    op: "constraint.add",
    id,
    title: `约束 ${id}`,
    rule: "候选产物必须通过实际检查",
    scope: "交付",
    forbidden: "不得用自报代替运行",
    verification: "重跑指定检查命令",
    status: "confirmed",
    sourceInputId: "U-SOURCE",
    confirmedInputId: "U-CONFIRM",
    ...overrides,
  };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function runCli(args, timeout = 20_000) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout,
  });
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function failure(result, code) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).error.code, code);
}

function verifyArgs(project, revision, artifact, command, overrides = {}) {
  return [
    "verify",
    "--project", project,
    "--constraint", overrides.constraint ?? "C-1",
    "--artifact", artifact,
    "--platform", overrides.platform ?? "linux-x64",
    "--executor", "test-node",
    "--expected-revision", String(revision),
    "--actor", "delivery-test",
    ...(overrides.timeout === undefined ? [] : ["--timeout", String(overrides.timeout)]),
    "--",
    ...command,
  ];
}

function seedVerificationProject(project, status = "confirmed") {
  const store = new ProjectStore(project);
  try {
    apply(store, [
      input("U-SOURCE"),
      input("U-CONFIRM"),
      node("N-ROOT"),
      constraint("C-1", status === "confirmed" ? {} : {
        status,
        confirmedInputId: undefined,
      }),
    ].map((change) => {
      if (change.confirmedInputId !== undefined) return change;
      const copy = { ...change };
      delete copy.confirmedInputId;
      return copy;
    }));
    return store.info().revision;
  } finally {
    store.close();
  }
}

function reportSeed(store) {
  apply(store, [
    input("U-SOURCE"),
    input("U-CONFIRM"),
    input("U-RELEASE"),
    input("O-OBS", "observation"),
    node("N-TOP"),
    node("N-ROOT", { parentId: "N-TOP" }),
    node("N-LEAF", { parentId: "N-ROOT" }),
    node("N-OUT", { parentId: "N-TOP" }),
  ]);
}

test("V1/V2 verify记录pass、fail、not-run与超时", (t) => {
  const { project } = fixture(t);
  let revision = seedVerificationProject(project);
  writeFileSync(join(project, "artifact.txt"), "stable");

  const passed = success(runCli(verifyArgs(project, revision, "artifact.txt", [
    process.execPath, "-e", "process.stdout.write('ok')",
  ])));
  assert.equal(passed.result, "pass");
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.artifactSha256, sha256("stable"));
  assert.match(passed.id, /^V-\d+-[0-9a-f]{6}$/u);

  let store = new ProjectStore(project);
  let records;
  try {
    records = store.verifications();
    revision = store.info().revision;
  } finally {
    store.close();
  }
  assert.equal(records[0].artifact, "artifact.txt");
  assert.equal(records[0].method, JSON.stringify([process.execPath, "-e", "process.stdout.write('ok')"]));
  assert.equal(records[0].exitCode, 0);
  assert.equal(records[0].artifactSha256, sha256("stable"));

  const failed = success(runCli(verifyArgs(project, revision, "artifact.txt", [
    process.execPath, "-e", "process.stderr.write('bad');process.exit(7)",
  ])));
  assert.equal(failed.result, "fail");
  assert.equal(failed.exitCode, 7);
  revision = failed.revision;

  const missing = success(runCli(verifyArgs(project, revision, "artifact.txt", [
    `pm-command-that-does-not-exist-${Date.now()}`,
  ])));
  assert.equal(missing.result, "not-run");
  assert.equal(missing.exitCode, null);
  revision = missing.revision;

  const timedOut = success(runCli(verifyArgs(project, revision, "artifact.txt", [
    process.execPath, "-e", "setTimeout(() => {}, 5000)",
  ], { timeout: 0.05 }), 10_000));
  assert.equal(timedOut.result, "not-run");
  assert.equal(timedOut.exitCode, null);
});

test("V3 检查期间修改产物会失败并记录说明", (t) => {
  const { project } = fixture(t);
  const revision = seedVerificationProject(project);
  writeFileSync(join(project, "artifact.txt"), "before");
  const result = success(runCli(verifyArgs(project, revision, "artifact.txt", [
    process.execPath,
    "-e",
    "require('node:fs').writeFileSync(process.argv[1], 'after')",
    "artifact.txt",
  ])));
  assert.equal(result.result, "fail");
  assert.equal(result.exitCode, 0);
  const store = new ProjectStore(project);
  try {
    assert.match(store.verifications()[0].details, /检查期间产物被改动/u);
  } finally {
    store.close();
  }
});

test("V4 proposed、根外产物与符号链接被拒绝", (t) => {
  const proposed = fixture(t, "pm-delivery-proposed-");
  let revision = seedVerificationProject(proposed.project, "proposed");
  writeFileSync(join(proposed.project, "artifact.txt"), "x");
  failure(runCli(verifyArgs(proposed.project, revision, "artifact.txt", [process.execPath, "-e", ""])), "INVALID_STATE");

  const regular = fixture(t, "pm-delivery-path-");
  revision = seedVerificationProject(regular.project);
  writeFileSync(join(regular.temporary, "outside.txt"), "outside");
  failure(runCli(verifyArgs(regular.project, revision, "../outside.txt", [process.execPath, "-e", ""])), "INVALID_ARGUMENT");

  if (process.platform !== "win32") {
    writeFileSync(join(regular.project, "target.txt"), "target");
    symlinkSync("target.txt", join(regular.project, "link.txt"));
    failure(runCli(verifyArgs(regular.project, revision, "link.txt", [process.execPath, "-e", ""])), "INVALID_ARGUMENT");
  }
});

test("V5/V6 report识别unverified、pass、stale与多平台fail", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    reportSeed(store);
    apply(store, [constraint("C-1", { nodeIds: ["N-ROOT"] })]);
    writeFileSync(join(project, "artifact.txt"), "one");

    let report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.acceptance.state, "blocked");
    assert.equal(report.acceptance.blockers[0].reason, "unverified");

    applyTrusted(store, [{
      op: "verification.add",
      id: "V-PASS",
      constraintId: "C-1",
      artifact: "artifact.txt",
      artifactSha256: sha256("one"),
      method: JSON.stringify([process.execPath, "-e", ""]),
      exitCode: 0,
      result: "pass",
      platform: "linux",
      executor: "test",
    }]);
    report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.acceptance.state, "passed");

    writeFileSync(join(project, "artifact.txt"), "two");
    report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.acceptance.state, "blocked");
    assert.match(report.acceptance.blockers[0].reason, /stale/u);

    apply(store, [{
      op: "verification.add",
      id: "V-WIN-FAIL",
      constraintId: "C-1",
      artifact: "artifact.txt",
      artifactSha256: sha256("two"),
      method: JSON.stringify([process.execPath, "-e", "process.exit(1)"]),
      exitCode: 1,
      result: "fail",
      platform: "win32",
      executor: "test",
    }]);
    report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.match(report.acceptance.blockers[0].reason, /fail/u);
  } finally {
    store.close();
  }
});

test("V7/V8 开放审查阻断，task与acceptance互不推导", (t) => {
  const { project } = fixture(t);
  let store = new ProjectStore(project);
  try {
    reportSeed(store);
    apply(store, [constraint("C-1", { nodeIds: ["N-ROOT"] })]);
    writeFileSync(join(project, "artifact.txt"), "ok");
    applyTrusted(store, [{
      op: "verification.add",
      id: "V-PASS",
      constraintId: "C-1",
      artifact: "artifact.txt",
      artifactSha256: sha256("ok"),
      method: "检查",
      exitCode: 0,
      result: "pass",
      platform: "linux",
      executor: "test",
    }]);
    let report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.task.state, "incomplete");
    assert.equal(report.acceptance.state, "passed");

    apply(store, [{
      op: "review.add",
      id: "R-ASK",
      nodeId: "N-LEAF",
      test: "失败测试",
      assertion: "需求未定",
      classification: "requirement-undecided",
      decision: "ask-user",
    }]);
    report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.acceptance.state, "blocked");
    assert.equal(report.acceptance.blockers.some(({ reviewId }) => reviewId === "R-ASK"), true);
    apply(store, [{ op: "node.update", id: "N-LEAF", patch: { state: "cancelled" } }]);
    report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.task.state, "complete");
    assert.equal(report.acceptance.state, "blocked");
  } finally {
    store.close();
  }

  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_nodes SET state = 'done', evidence = '' WHERE id = 'N-LEAF'").run();
  } finally {
    db.close();
  }
  store = new ProjectStore(project);
  try {
    const report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.deepEqual(report.task.doneWithoutEvidence, ["N-LEAF"]);
    assert.deepEqual(report.task.pending, ["N-LEAF"]);
  } finally {
    store.close();
  }
});

test("V9 release只接受存在的user输入且不影响其它部分", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    reportSeed(store);
    const none = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.deepEqual(none.release, {
      authorized: false,
      reason: "需用户单独授权；本工具不发布",
    });
    assert.equal(deliveryReport(store, {
      project,
      rootId: "N-ROOT",
      releaseInputId: "O-OBS",
    }).release.authorized, false);
    assert.deepEqual(deliveryReport(store, {
      project,
      rootId: "N-ROOT",
      releaseInputId: "U-RELEASE",
    }).release, { authorized: true, inputId: "U-RELEASE" });
    const cliReport = success(runCli([
      "report", "--project", project, "--root", "N-ROOT", "--release-input", "U-RELEASE",
    ]));
    assert.deepEqual(cliReport.release, { authorized: true, inputId: "U-RELEASE" });
    assert.equal(deliveryReport(store, {
      project,
      rootId: "N-ROOT",
      releaseInputId: "U-MISSING",
    }).release.authorized, false);
  } finally {
    store.close();
  }
});

test("V10 子树外约束排除，根祖先约束计入", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    reportSeed(store);
    apply(store, [
      constraint("C-ANCESTOR", { nodeIds: ["N-TOP"] }),
      constraint("C-OUTSIDE", { nodeIds: ["N-OUT"] }),
    ]);
    const report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.deepEqual(
      report.acceptance.blockers.map(({ constraintId }) => constraintId),
      ["C-ANCESTOR"],
    );
  } finally {
    store.close();
  }
});

// —— 主智能体复核（T-126）证实的缺陷 ——

test("V11 约束在核验之后被改写并重新确认：旧的pass不再算数", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    reportSeed(store);
    apply(store, [input("U-CONFIRM-2"), constraint("C-1", { nodeIds: ["N-ROOT"] })]);
    writeFileSync(join(project, "artifact.txt"), "one");
    applyTrusted(store, [{
      op: "verification.add",
      id: "V-OLD",
      constraintId: "C-1",
      artifact: "artifact.txt",
      artifactSha256: sha256("one"),
      method: JSON.stringify([process.execPath, "-e", ""]),
      exitCode: 0,
      result: "pass",
      platform: "linux",
      executor: "test",
    }]);
    assert.equal(deliveryReport(store, { project, rootId: "N-ROOT" }).acceptance.state, "passed");
    apply(store, [{
      op: "constraint.update",
      id: "C-1",
      patch: { forbidden: "改写或删除用户已有文件", confirmedInputId: "U-CONFIRM-2" },
    }]);
    assert.equal(store.constraint("C-1").status, "confirmed");
    const report = deliveryReport(store, { project, rootId: "N-ROOT" });
    assert.equal(report.acceptance.state, "blocked");
    assert.equal(report.acceptance.blockers[0].constraintId, "C-1");
  } finally {
    store.close();
  }
});

// —— 第1轮审查（T-126）证实的缺陷 ——

test("V12 普通批次不能直接记录pass（自报不算）；只有执行器通道可以", (t) => {
  const { project } = fixture(t);
  const store = new ProjectStore(project);
  try {
    reportSeed(store);
    apply(store, [constraint("C-1", { nodeIds: ["N-ROOT"] })]);
    writeFileSync(join(project, "artifact.txt"), "one");
    const fake = {
      op: "verification.add",
      id: "V-SELF",
      constraintId: "C-1",
      artifact: "artifact.txt",
      artifactSha256: sha256("one"),
      method: "自报",
      exitCode: 0,
      result: "pass",
      platform: "linux",
      executor: "agent",
    };
    const revision = store.info().revision;
    assert.throws(() => apply(store, [fake]), (error) => error?.code === "INVALID_STATE");
    assert.equal(store.info().revision, revision);
    assert.equal(deliveryReport(store, { project, rootId: "N-ROOT" }).acceptance.state, "blocked");
    // fail与not-run仍可由普通批次记录（它们只会阻断，不会放行）。
    apply(store, [{ ...fake, id: "V-FAIL", result: "fail", exitCode: 1 }]);
  } finally {
    store.close();
  }
});

test("V13 检查期间产物被换成内容相同的符号链接→记为fail", { skip: process.platform === "win32" && "Windows创建符号链接需要特权" }, (t) => {
  const { project } = fixture(t);
  const revision = seedVerificationProject(project);
  writeFileSync(join(project, "artifact.txt"), "same");
  writeFileSync(join(project, "copy.txt"), "same");
  const swap = [
    process.execPath, "-e",
    "const fs=require('fs');fs.rmSync('artifact.txt');fs.symlinkSync('copy.txt','artifact.txt');",
  ];
  const result = success(runCli(verifyArgs(project, revision, "artifact.txt", swap)));
  assert.equal(result.result, "fail");
});

test("V14 检查输出超过8 MiB且退出0→仍记为pass，details只留末尾", (t) => {
  const { project } = fixture(t);
  const revision = seedVerificationProject(project);
  writeFileSync(join(project, "artifact.txt"), "big");
  const loud = [
    process.execPath, "-e",
    "const chunk='x'.repeat(1024*1024);for(let i=0;i<10;i++)process.stdout.write(chunk);process.stdout.write('END');",
  ];
  const result = success(runCli(verifyArgs(project, revision, "artifact.txt", loud), 120_000));
  assert.equal(result.result, "pass");
  assert.equal(result.exitCode, 0);
});
