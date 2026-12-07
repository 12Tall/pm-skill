import assert from "node:assert/strict";
import test from "node:test";

const {
  MAX_COMPACTIONS,
  countCompactions,
  createCheckpoint,
  decideCompaction,
  validateCheckpoint,
} = await import("../src/compaction-policy.js");

const SESSION_ID = "session-acceptance-001";
const CREATED_AT = "2026-01-02T03:04:05.678Z";

function compaction(id) {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: CREATED_AT,
    summary: `summary ${id}`,
    firstKeptEntryId: id,
    tokensBefore: 100,
  };
}

function baseline(sessionId, value) {
  return {
    type: "custom",
    id: `baseline-${sessionId}`,
    parentId: null,
    timestamp: CREATED_AT,
    customType: "pm-compaction-baseline",
    data: { sessionId, baseline: value },
  };
}

function checkpointInput(overrides = {}) {
  return {
    sessionId: SESSION_ID,
    sessionFile: "/synthetic/sessions/session-acceptance-001.jsonl",
    createdAt: CREATED_AT,
    compactions: 5,
    reason: "manual",
    usage: {
      tokens: 70_000,
      contextWindow: 100_000,
      percent: 70,
    },
    summary: "Most recent compacted summary",
    lastUserMessage: "Continue from the bounded acceptance fixture.",
    git: {
      branch: "main",
      head: "0123456789abcdef0123456789abcdef01234567",
      changedFiles: ["src/a.js", "docs/说明.md"],
    },
    plan: {
      project: { name: "SYNTHETIC TEST ONLY" },
      counts: { nodes: 3 },
    },
    ...overrides,
  };
}

function expectInvalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

test("MAX_COMPACTIONS and decision results enforce the exact fifth/sixth boundary", () => {
  assert.equal(MAX_COMPACTIONS, 5);
  for (const count of [0, 1, 2, 3, 4]) {
    assert.deepEqual(decideCompaction({ status: "known", count }), {
      action: "allow",
      count,
    });
  }
  for (const count of [5, 6, 99]) {
    assert.deepEqual(decideCompaction({ status: "known", count }), {
      action: "deny",
      reason: "limit",
      count,
    });
  }
  assert.deepEqual(
    decideCompaction({ status: "unknown", reason: "entries unavailable" }),
    { action: "deny", reason: "unknown", count: null },
  );
});

test("countCompactions counts every appended tree branch and ignores non-compaction outcomes", () => {
  const entries = [
    { type: "message", id: "root", parentId: null },
    { ...compaction("on-active-1"), parentId: "root" },
    { ...compaction("abandoned-1"), parentId: "root" },
    { type: "session_compact_failed", aborted: false },
    { type: "session_compact_failed", aborted: true },
    { ...compaction("on-active-2"), parentId: "on-active-1" },
    { ...compaction("abandoned-2"), parentId: "abandoned-1" },
    { ...compaction("another-root"), parentId: null },
  ];
  assert.deepEqual(countCompactions(entries, SESSION_ID), {
    status: "known",
    count: 5,
  });
});

test("a fork/clone baseline is session-scoped and subtracts copied compactions", () => {
  const entries = [
    compaction("copied-1"),
    compaction("copied-2"),
    compaction("copied-3"),
    baseline("different-session", 99),
    baseline(SESSION_ID, 3),
    compaction("new-1"),
    compaction("new-2"),
  ];
  assert.deepEqual(countCompactions(entries, SESSION_ID), {
    status: "known",
    count: 2,
  });
  assert.deepEqual(countCompactions(entries, "no-baseline-session"), {
    status: "known",
    count: 5,
  });
});

test("unreadable entries and malformed matching baselines fail closed as unknown", () => {
  const inaccessibleEntry = {};
  Object.defineProperty(inaccessibleEntry, "type", {
    enumerable: true,
    get() {
      throw new Error("synthetic unreadable entry");
    },
  });
  const inaccessibleArray = new Proxy([], {
    get(target, property, receiver) {
      if (property === "length") throw new Error("synthetic unreadable list");
      return Reflect.get(target, property, receiver);
    },
  });
  const malformedBaseline = {
    type: "custom",
    customType: "pm-compaction-baseline",
    data: { sessionId: SESSION_ID, baseline: -1 },
  };

  for (const entries of [null, {}, inaccessibleArray, [inaccessibleEntry], [malformedBaseline]]) {
    const result = countCompactions(entries, SESSION_ID);
    assert.equal(result.status, "unknown");
    assert.equal(typeof result.reason, "string");
    assert.ok(result.reason.length > 0);
  }
});

test("createCheckpoint emits only the closed v1 envelope and fills absent values with null", () => {
  const value = createCheckpoint({
    sessionId: SESSION_ID,
    sessionFile: null,
    createdAt: CREATED_AT,
    compactions: 0,
    reason: "manual",
  });
  assert.deepEqual(Object.keys(value).sort(), [
    "compactions",
    "contract",
    "createdAt",
    "git",
    "lastUserMessage",
    "plan",
    "reason",
    "sessionFile",
    "sessionId",
    "summary",
    "usage",
    "version",
  ]);
  assert.deepEqual(value, {
    contract: "pm.session-checkpoint",
    version: 1,
    sessionId: SESSION_ID,
    sessionFile: null,
    createdAt: CREATED_AT,
    compactions: 0,
    reason: "manual",
    usage: null,
    summary: null,
    lastUserMessage: null,
    git: null,
    plan: null,
  });
  assert.doesNotThrow(() => validateCheckpoint(value));
});

test("a complete checkpoint round-trips without sharing mutable input references", () => {
  const input = checkpointInput();
  const value = createCheckpoint(input);
  assert.equal(value.contract, "pm.session-checkpoint");
  assert.equal(value.version, 1);
  assert.deepEqual(
    Object.fromEntries(Object.entries(value).filter(([key]) => !["contract", "version"].includes(key))),
    input,
  );
  assert.doesNotThrow(() => validateCheckpoint(value));

  input.git.changedFiles.push("later-secret.txt");
  input.plan.project.name = "mutated";
  assert.deepEqual(value.git.changedFiles, ["src/a.js", "docs/说明.md"]);
  assert.equal(value.plan.project.name, "SYNTHETIC TEST ONLY");
});

test("summary and latest-user-message limits accept the boundary and reject one over", () => {
  assert.equal(createCheckpoint(checkpointInput({ summary: "s".repeat(32_000) })).summary.length, 32_000);
  assert.equal(
    createCheckpoint(checkpointInput({ lastUserMessage: "u".repeat(4_000) })).lastUserMessage.length,
    4_000,
  );
  expectInvalid(() => createCheckpoint(checkpointInput({ summary: "s".repeat(32_001) })));
  expectInvalid(() => createCheckpoint(checkpointInput({ lastUserMessage: "u".repeat(4_001) })));
});

test("git changed-file names accept exactly 200 entries and reject 201", () => {
  const files = Array.from({ length: 200 }, (_, index) => `changed/file-${index}.js`);
  const value = createCheckpoint(checkpointInput({
    git: { branch: "main", head: null, changedFiles: files },
  }));
  assert.equal(value.git.changedFiles.length, 200);
  expectInvalid(() => createCheckpoint(checkpointInput({
    git: { branch: "main", head: null, changedFiles: [...files, "changed/overflow.js"] },
  })));
});

test("checkpoint validation is closed and rejects malformed versions, counts, fields, and extras", () => {
  const valid = createCheckpoint(checkpointInput());
  const invalidValues = [
    { ...valid, contract: "other.contract" },
    { ...valid, version: 2 },
    { ...valid, compactions: -1 },
    { ...valid, compactions: 1.5 },
    { ...valid, reason: "" },
    { ...valid, sessionId: null },
    { ...valid, summary: 42 },
    { ...valid, extra: true },
    Object.fromEntries(Object.entries(valid).filter(([key]) => key !== "plan")),
  ];
  for (const value of invalidValues) expectInvalid(() => validateCheckpoint(value));

  expectInvalid(() => createCheckpoint({ ...checkpointInput(), extra: true }));
  expectInvalid(() => createCheckpoint(checkpointInput({
    git: { branch: "main", head: null, changedFiles: [42] },
  })));
});

test("closed checkpoint creation neither accepts nor reflects chat, tool, environment, credential, or file-content fields", () => {
  const sentinel = "SYNTHETIC_SECRET_MUST_NOT_LEAK_029";
  for (const field of ["chat", "toolOutput", "environment", "credential", "fileContents"]) {
    let caught;
    try {
      createCheckpoint({ ...checkpointInput(), [field]: sentinel });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught?.code, "INVALID_ARGUMENT");
    assert.doesNotMatch(String(caught?.message ?? ""), new RegExp(sentinel));
  }

  const serialized = JSON.stringify(createCheckpoint(checkpointInput()));
  assert.doesNotMatch(serialized, new RegExp(sentinel));
});
