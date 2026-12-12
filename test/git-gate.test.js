import assert from "node:assert/strict";
import test from "node:test";

import { evaluateMergeGate, summarizeChecks } from "../src/git-gate.js";

function validInput() {
  return {
    repo: "owner/repo",
    pr: {
      number: 93,
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc123",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      url: "https://github.com/owner/repo/pull/93",
    },
    checks: [{ name: "test", bucket: "pass" }],
    reviewedSha: "abc123",
    mergeMethod: "squash",
    taskOwned: true,
    unresolvedThreads: 0,
    deploymentGated: false,
  };
}

function gate(result, id) {
  return result.gates.find((item) => item.id === id);
}

function assertInvalid(action) {
  assert.throws(action, (error) => error?.code === "INVALID_ARGUMENT");
}

test("summarizeChecks applies verdict precedence and preserves bucket order", () => {
  assert.equal(summarizeChecks([]).verdict, "none");
  assert.equal(summarizeChecks([{ name: "ok", bucket: "pass" }]).verdict, "pass");
  assert.equal(summarizeChecks([
    { name: "wait", bucket: "pending" },
    { name: "odd", bucket: "future" },
  ]).verdict, "pending");
  assert.equal(summarizeChecks([
    { name: "wait", bucket: "pending" },
    { name: "bad", bucket: "cancel" },
  ]).verdict, "fail");
  assert.equal(summarizeChecks([{ name: "skip", bucket: "skipping" }]).verdict, "unconfirmed");

  const summary = summarizeChecks([
    { name: "p1", bucket: "pass", ignored: true },
    { name: "f1", bucket: "fail" },
    { name: "p2", bucket: "pass" },
    { name: "u1", bucket: "mystery" },
    { name: "c1", bucket: "cancel" },
  ]);
  assert.equal(summary.total, 5);
  assert.deepEqual(summary.buckets, {
    pass: ["p1", "p2"],
    pending: [],
    fail: ["f1"],
    cancel: ["c1"],
    skipping: [],
    unknown: ["u1"],
  });
});

test("summarizeChecks rejects invalid shapes", () => {
  assertInvalid(() => summarizeChecks({}));
  assertInvalid(() => summarizeChecks([null]));
  assertInvalid(() => summarizeChecks([{ name: "test" }]));
  assertInvalid(() => summarizeChecks([{ name: 1, bucket: "pass" }]));
});

test("evaluateMergeGate returns ordered true gates and exact merge argv", () => {
  const result = evaluateMergeGate(validInput());
  assert.equal(result.eligible, true);
  assert.deepEqual(result.gates.map(({ id, ok }) => [id, ok]), [
    ["open-not-draft", true],
    ["head-reviewed", true],
    ["checks-pass", true],
    ["review-approved", true],
    ["no-conflict", true],
    ["threads-resolved", true],
    ["merge-method", true],
    ["task-owned", true],
    ["no-gated-deploy", true],
  ]);
  assert.deepEqual(result.argv, [
    "pr", "merge", "93", "-R", "owner/repo", "--squash",
    "--match-head-commit", "abc123",
  ]);
});

test("evaluateMergeGate maps every false and unknown branch", () => {
  const cases = [
    ["open-not-draft", (input) => { input.pr.state = "CLOSED"; }, false],
    ["head-reviewed", (input) => { input.reviewedSha = "different"; }, false],
    ["checks-pass", (input) => { input.checks[0].bucket = "fail"; }, false],
    ["checks-pass", (input) => { input.checks[0].bucket = "pending"; }, null],
    ["checks-pass", (input) => { input.checks = []; }, null],
    ["review-approved", (input) => { input.pr.reviewDecision = "CHANGES_REQUESTED"; }, false],
    ["review-approved", (input) => { input.pr.reviewDecision = ""; }, null],
    ["no-conflict", (input) => { input.pr.mergeable = "CONFLICTING"; }, false],
    ["no-conflict", (input) => { input.pr.mergeable = "UNKNOWN"; }, null],
    ["threads-resolved", (input) => { input.unresolvedThreads = 2; }, false],
    ["threads-resolved", (input) => { input.unresolvedThreads = null; }, null],
    ["merge-method", (input) => { input.mergeMethod = null; }, null],
    ["task-owned", (input) => { input.taskOwned = false; }, false],
    ["no-gated-deploy", (input) => { input.deploymentGated = true; }, false],
    ["no-gated-deploy", (input) => { input.deploymentGated = null; }, null],
  ];
  for (const [id, change, expected] of cases) {
    const input = validInput();
    change(input);
    const result = evaluateMergeGate(input);
    assert.equal(gate(result, id).ok, expected, id);
    assert.equal(result.eligible, false, id);
    assert.equal(result.argv, null, id);
  }
});

test("evaluateMergeGate validates exact input and field types", () => {
  const missing = validInput();
  delete missing.repo;
  assertInvalid(() => evaluateMergeGate(missing));

  const extra = validInput();
  extra.other = true;
  assertInvalid(() => evaluateMergeGate(extra));

  const badMethod = validInput();
  badMethod.mergeMethod = "fast-forward";
  assertInvalid(() => evaluateMergeGate(badMethod));

  const badThreads = validInput();
  badThreads.unresolvedThreads = -1;
  assertInvalid(() => evaluateMergeGate(badThreads));

  const missingPrKey = validInput();
  delete missingPrKey.pr.url;
  assertInvalid(() => evaluateMergeGate(missingPrKey));
});

test("gate reasons truncate long observed strings", () => {
  const input = validInput();
  input.pr.reviewDecision = "x".repeat(200);
  const reason = gate(evaluateMergeGate(input), "review-approved").reason;
  assert.equal(reason.includes("x".repeat(81)), false);
  assert.equal(reason.includes("x".repeat(79)), true);
});

// Added by the main agent after review round 1 (low): the contract types
// reviewedSha as a string, so "" is a mismatch, not an input error.
test("empty reviewedSha fails head-reviewed instead of throwing", () => {
  const input = validInput();
  input.reviewedSha = "";
  const result = evaluateMergeGate(input);
  assert.equal(result.gates.find(({ id }) => id === "head-reviewed").ok, false);
  assert.equal(result.eligible, false);
  assert.equal(result.argv, null);
});
