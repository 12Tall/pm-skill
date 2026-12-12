const CHECK_BUCKETS = ["pass", "pending", "fail", "cancel", "skipping"];
const MERGE_GATE_KEYS = [
  "repo",
  "pr",
  "checks",
  "reviewedSha",
  "mergeMethod",
  "taskOwned",
  "unresolvedThreads",
  "deploymentGated",
];
const PR_KEYS = [
  "number",
  "state",
  "isDraft",
  "headRefOid",
  "mergeable",
  "reviewDecision",
  "url",
];

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  throw error;
}

function plainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(`${name} must be an object`);
  }
}

function requireKeys(value, keys, name, exact = false) {
  const present = Object.keys(value);
  if (keys.some((key) => !Object.hasOwn(value, key))) {
    invalid(`${name} is missing required keys`);
  }
  if (exact && (present.length !== keys.length || present.some((key) => !keys.includes(key)))) {
    invalid(`${name} has unexpected keys`);
  }
}

function requireString(value, name, { nullable = false, nonEmpty = false } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== "string" || (nonEmpty && value.length === 0)) {
    invalid(`${name} must be ${nullable ? "a string or null" : "a string"}`);
  }
}

function validateChecks(checks) {
  if (!Array.isArray(checks)) invalid("checks must be an array");
  for (const item of checks) {
    plainObject(item, "check");
    if (typeof item.name !== "string" || typeof item.bucket !== "string") {
      invalid("each check must have string name and bucket");
    }
  }
}

function validateMergeGate(input) {
  plainObject(input, "merge gate input");
  requireKeys(input, MERGE_GATE_KEYS, "merge gate input", true);

  if (typeof input.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(input.repo)) {
    invalid("repo must be OWNER/REPO");
  }

  plainObject(input.pr, "pr");
  requireKeys(input.pr, PR_KEYS, "pr");
  if (!Number.isSafeInteger(input.pr.number) || input.pr.number <= 0) {
    invalid("pr.number must be a positive integer");
  }
  requireString(input.pr.state, "pr.state");
  if (typeof input.pr.isDraft !== "boolean") invalid("pr.isDraft must be boolean");
  requireString(input.pr.headRefOid, "pr.headRefOid", { nonEmpty: true });
  requireString(input.pr.mergeable, "pr.mergeable", { nullable: true });
  requireString(input.pr.reviewDecision, "pr.reviewDecision", { nullable: true });
  requireString(input.pr.url, "pr.url");

  validateChecks(input.checks);
  requireString(input.reviewedSha, "reviewedSha");
  if (!["merge", "squash", "rebase", null].includes(input.mergeMethod)) {
    invalid("mergeMethod is invalid");
  }
  if (typeof input.taskOwned !== "boolean") invalid("taskOwned must be boolean");
  if (
    input.unresolvedThreads !== null &&
    (!Number.isSafeInteger(input.unresolvedThreads) || input.unresolvedThreads < 0)
  ) {
    invalid("unresolvedThreads must be a non-negative integer or null");
  }
  if (input.deploymentGated !== null && typeof input.deploymentGated !== "boolean") {
    invalid("deploymentGated must be boolean or null");
  }
}

function observed(value) {
  if (typeof value !== "string") return JSON.stringify(value);
  const characters = Array.from(value);
  const shortened = characters.length > 80
    ? `${characters.slice(0, 79).join("")}…`
    : value;
  return JSON.stringify(shortened);
}

function gate(id, ok, reason) {
  return { id, ok, reason };
}

export function summarizeChecks(checks) {
  validateChecks(checks);
  const buckets = {
    pass: [],
    pending: [],
    fail: [],
    cancel: [],
    skipping: [],
    unknown: [],
  };
  for (const check of checks) {
    const bucket = CHECK_BUCKETS.includes(check.bucket) ? check.bucket : "unknown";
    buckets[bucket].push(check.name);
  }

  let verdict;
  if (checks.length === 0) verdict = "none";
  else if (buckets.fail.length > 0 || buckets.cancel.length > 0) verdict = "fail";
  else if (buckets.pending.length > 0) verdict = "pending";
  else if (buckets.skipping.length > 0 || buckets.unknown.length > 0) verdict = "unconfirmed";
  else verdict = "pass";

  return { verdict, total: checks.length, buckets };
}

export function evaluateMergeGate(input) {
  validateMergeGate(input);
  const checksVerdict = summarizeChecks(input.checks).verdict;
  const checksOk = checksVerdict === "pass"
    ? true
    : checksVerdict === "fail" ? false : null;
  const reviewOk = input.pr.reviewDecision === "APPROVED"
    ? true
    : ["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(input.pr.reviewDecision)
      ? false
      : null;
  const conflictOk = input.pr.mergeable === "MERGEABLE"
    ? true
    : input.pr.mergeable === "CONFLICTING" ? false : null;
  const threadsOk = input.unresolvedThreads === null
    ? null
    : input.unresolvedThreads === 0;
  const deploymentOk = input.deploymentGated === null
    ? null
    : input.deploymentGated === false;

  const gates = [
    gate(
      "open-not-draft",
      input.pr.state === "OPEN" && input.pr.isDraft === false,
      `state=${observed(input.pr.state)}, isDraft=${observed(input.pr.isDraft)}`,
    ),
    gate(
      "head-reviewed",
      input.pr.headRefOid === input.reviewedSha,
      `headRefOid=${observed(input.pr.headRefOid)}, reviewedSha=${observed(input.reviewedSha)}`,
    ),
    gate("checks-pass", checksOk, `checks verdict=${observed(checksVerdict)}`),
    gate(
      "review-approved",
      reviewOk,
      `reviewDecision=${observed(input.pr.reviewDecision)}`,
    ),
    gate("no-conflict", conflictOk, `mergeable=${observed(input.pr.mergeable)}`),
    gate(
      "threads-resolved",
      threadsOk,
      `unresolvedThreads=${observed(input.unresolvedThreads)}`,
    ),
    gate("merge-method", input.mergeMethod === null ? null : true, `mergeMethod=${observed(input.mergeMethod)}`),
    gate("task-owned", input.taskOwned, `taskOwned=${observed(input.taskOwned)}`),
    gate(
      "no-gated-deploy",
      deploymentOk,
      `deploymentGated=${observed(input.deploymentGated)}`,
    ),
  ];
  const eligible = gates.every(({ ok }) => ok === true);
  const argv = eligible
    ? [
        "pr",
        "merge",
        String(input.pr.number),
        "-R",
        input.repo,
        `--${input.mergeMethod}`,
        "--match-head-commit",
        input.reviewedSha,
      ]
    : null;
  return { eligible, gates, argv };
}
