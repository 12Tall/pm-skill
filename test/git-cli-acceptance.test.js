import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { CAPABILITIES } from "../src/capabilities.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const gitCli = resolve(root, "src/git-cli.js");
const rolesCli = resolve(root, "src/roles-cli.js");

function spawnGit(args, input = "") {
  return spawnSync(process.execPath, [gitCli, ...args], {
    cwd: root,
    input,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function runJson(command, value) {
  const result = spawnGit([command], JSON.stringify(value));
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^[^\n]+\n$/u);
  return JSON.parse(result.stdout);
}

function assertInvalid(result) {
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^[^\n]+\n$/u);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, "INVALID_ARGUMENT");
  assert.equal(typeof payload.error.message, "string");
  return payload.error;
}

function emptyBuckets() {
  return {
    pass: [],
    pending: [],
    fail: [],
    cancel: [],
    skipping: [],
    unknown: [],
  };
}

function passingGate(overrides = {}) {
  const base = {
    repo: "octo/example",
    pr: {
      number: 42,
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc123",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      url: "https://example.invalid/octo/example/pull/42",
      ignored: "allowed inside pr",
    },
    checks: [{ name: "build", bucket: "pass", state: "SUCCESS", link: "ignored" }],
    reviewedSha: "abc123",
    mergeMethod: "squash",
    taskOwned: true,
    unresolvedThreads: 0,
    deploymentGated: false,
  };
  return {
    ...base,
    ...overrides,
    pr: { ...base.pr, ...(overrides.pr ?? {}) },
  };
}

function gateMap(payload) {
  assert.deepEqual(payload.gates.map(({ id }) => id), [
    "open-not-draft",
    "head-reviewed",
    "checks-pass",
    "review-approved",
    "no-conflict",
    "threads-resolved",
    "merge-method",
    "task-owned",
    "no-gated-deploy",
  ]);
  return new Map(payload.gates.map((gate) => [gate.id, gate]));
}

test("K1 checks returns every verdict and preserves bucket input order", async (t) => {
  const cases = [
    ["none", [], emptyBuckets()],
    ["pass", [
      { name: "unit", bucket: "pass", state: "SUCCESS" },
      { name: "lint", bucket: "pass", link: "https://example.invalid" },
    ], { ...emptyBuckets(), pass: ["unit", "lint"] }],
    ["pending", [
      { name: "p2", bucket: "pending" },
      { name: "ok", bucket: "pass" },
      { name: "p1", bucket: "pending" },
    ], { ...emptyBuckets(), pass: ["ok"], pending: ["p2", "p1"] }],
    ["fail", [
      { name: "cancelled", bucket: "cancel" },
      { name: "failed", bucket: "fail" },
      { name: "waiting", bucket: "pending" },
    ], { ...emptyBuckets(), pending: ["waiting"], fail: ["failed"], cancel: ["cancelled"] }],
    ["unconfirmed-skipping", [
      { name: "optional-2", bucket: "skipping" },
      { name: "optional-1", bucket: "skipping" },
    ], { ...emptyBuckets(), skipping: ["optional-2", "optional-1"] }],
    ["unconfirmed-unknown", [
      { name: "mystery-2", bucket: "neutral" },
      { name: "ok", bucket: "pass" },
      { name: "mystery-1", bucket: "timed_out" },
    ], { ...emptyBuckets(), pass: ["ok"], unknown: ["mystery-2", "mystery-1"] }],
  ];

  for (const [label, input, buckets] of cases) {
    await t.test(label, () => {
      const expectedVerdict = label.startsWith("unconfirmed") ? "unconfirmed" : label;
      assert.deepEqual(runJson("checks", input), {
        verdict: expectedVerdict,
        total: input.length,
        buckets,
      });
    });
  }
});

test("K2 checks rejects invalid JSON, non-arrays, and malformed items", () => {
  const inputs = [
    "not-json",
    JSON.stringify({}),
    JSON.stringify([null]),
    JSON.stringify([{}]),
    JSON.stringify([{ name: "build" }]),
    JSON.stringify([{ bucket: "pass" }]),
    JSON.stringify([{ name: 7, bucket: "pass" }]),
    JSON.stringify([{ name: "build", bucket: 7 }]),
  ];
  for (const input of inputs) assertInvalid(spawnGit(["checks"], input));
});

test("G1 all true gates are eligible with exact gh argv", () => {
  const payload = runJson("merge-gate", passingGate());
  assert.equal(payload.eligible, true);
  assert.deepEqual(payload.argv, [
    "pr", "merge", "42", "-R", "octo/example", "--squash",
    "--match-head-commit", "abc123",
  ]);
  for (const gate of gateMap(payload).values()) {
    assert.equal(gate.ok, true, gate.id);
    assert.equal(typeof gate.reason, "string");
    assert.ok(gate.reason.length > 0, gate.id);
  }
});

test("G2 every false or unknown gate branch blocks merge", async (t) => {
  const cases = [
    ["open-not-draft/state", "open-not-draft", false, { pr: { state: "CLOSED" } }],
    ["open-not-draft/draft", "open-not-draft", false, { pr: { isDraft: true } }],
    ["head-reviewed", "head-reviewed", false, { reviewedSha: "different" }],
    ["checks-pass/fail", "checks-pass", false, { checks: [{ name: "build", bucket: "fail" }] }],
    ["checks-pass/pending", "checks-pass", null, { checks: [{ name: "build", bucket: "pending" }] }],
    ["checks-pass/unconfirmed", "checks-pass", null, { checks: [{ name: "build", bucket: "skipping" }] }],
    ["checks-pass/none", "checks-pass", null, { checks: [] }],
    ["review-approved/changes", "review-approved", false, { pr: { reviewDecision: "CHANGES_REQUESTED" } }],
    ["review-approved/required", "review-approved", false, { pr: { reviewDecision: "REVIEW_REQUIRED" } }],
    ["review-approved/empty", "review-approved", null, { pr: { reviewDecision: "" } }],
    ["review-approved/null", "review-approved", null, { pr: { reviewDecision: null } }],
    ["review-approved/other", "review-approved", null, { pr: { reviewDecision: "DISMISSED" } }],
    ["no-conflict/conflicting", "no-conflict", false, { pr: { mergeable: "CONFLICTING" } }],
    ["no-conflict/unknown", "no-conflict", null, { pr: { mergeable: "UNKNOWN" } }],
    ["threads-resolved/count", "threads-resolved", false, { unresolvedThreads: 2 }],
    ["threads-resolved/invisible", "threads-resolved", null, { unresolvedThreads: null }],
    ["merge-method", "merge-method", null, { mergeMethod: null }],
    ["task-owned", "task-owned", false, { taskOwned: false }],
    ["no-gated-deploy/gated", "no-gated-deploy", false, { deploymentGated: true }],
    ["no-gated-deploy/unchecked", "no-gated-deploy", null, { deploymentGated: null }],
  ];

  for (const [label, id, expected, overrides] of cases) {
    await t.test(label, () => {
      const payload = runJson("merge-gate", passingGate(overrides));
      assert.equal(payload.eligible, false);
      assert.equal(payload.argv, null);
      const gate = gateMap(payload).get(id);
      assert.equal(gate.ok, expected);
      assert.equal(typeof gate.reason, "string");
      assert.ok(gate.reason.length > 0);
    });
  }
});

test("G3 rejects top-level key errors and invalid constrained values", () => {
  const missing = passingGate();
  delete missing.repo;
  const extra = { ...passingGate(), extra: true };
  const missingPrKey = passingGate();
  delete missingPrKey.pr.url;
  const cases = [
    missing,
    extra,
    missingPrKey,
    passingGate({ mergeMethod: "fast-forward" }),
    passingGate({ unresolvedThreads: -1 }),
    passingGate({ unresolvedThreads: 1.5 }),
  ];
  for (const value of cases) {
    assertInvalid(spawnGit(["merge-gate"], JSON.stringify(value)));
  }
});

test("G4 reasons name but truncate a long observed review decision", () => {
  const observed = "X".repeat(200);
  const payload = runJson("merge-gate", passingGate({ pr: { reviewDecision: observed } }));
  const reason = gateMap(payload).get("review-approved").reason;
  assert.equal(reason.includes(observed), false);
  assert.match(reason, /X/u);
  const longestRun = Math.max(0, ...(reason.match(/X+/gu) ?? []).map((part) => part.length));
  assert.ok(longestRun <= 80, `observed value was echoed for ${longestRun} characters`);
});

test("H1 help succeeds; unknown commands and extra argv are invalid", () => {
  const helpResult = spawnGit(["--help"]);
  assert.equal(helpResult.status, 0, helpResult.stderr);
  assert.equal(helpResult.stderr, "");
  assert.match(helpResult.stdout, /^[^\n]+\n$/u);
  const help = JSON.parse(helpResult.stdout);
  assert.deepEqual(Object.keys(help), ["usage", "commands"]);
  assert.equal(typeof help.usage, "string");
  assert.equal(typeof help.commands.checks, "string");
  assert.equal(typeof help.commands["merge-gate"], "string");

  for (const args of [[], ["unknown"], ["checks", "extra"], ["merge-gate", "extra"], ["--help", "extra"]]) {
    assertInvalid(spawnGit(args, "[]"));
  }
});

test("H2 stdin over 1 MiB is invalid", () => {
  const oversized = `[${" ".repeat(1024 * 1024)}]`;
  assert.ok(Buffer.byteLength(oversized) > 1024 * 1024);
  assertInvalid(spawnGit(["checks"], oversized));
});

test("R1 registry rows exist after glab.mr-view and merge-gate card runs the local CLI", () => {
  const glabIndex = CAPABILITIES.findIndex(({ id }) => id === "glab.mr-view");
  const checksIndex = CAPABILITIES.findIndex(({ id }) => id === "git.checks-summary");
  const mergeIndex = CAPABILITIES.findIndex(({ id }) => id === "git.merge-gate");
  assert.ok(glabIndex >= 0);
  assert.equal(checksIndex, glabIndex + 1);
  assert.equal(mergeIndex, checksIndex + 1);

  assert.deepEqual(CAPABILITIES[checksIndex], {
    id: "git.checks-summary",
    role: "git",
    summary: "把gh pr checks的JSON分桶并给出确定结论；无检查≠通过",
    effect: "read",
    consent: "none",
    entry: { path: "src/git-cli.js", command: "checks", args: "< CHECKS_JSON" },
    mcp: null,
    doc: "docs/git/actions.md",
  });
  assert.deepEqual(CAPABILITIES[mergeIndex], {
    id: "git.merge-gate",
    role: "git",
    summary: "逐项判定合并门禁；任一项否或未知即不合并",
    effect: "read",
    consent: "none",
    entry: { path: "src/git-cli.js", command: "merge-gate", args: "< GATE_JSON" },
    mcp: null,
    doc: "docs/git/merging.md",
  });

  const result = spawnSync(process.execPath, [rolesCli, "cap", "--id", "git.merge-gate"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).run, `node ${root}/src/git-cli.js merge-gate < GATE_JSON`);
});
