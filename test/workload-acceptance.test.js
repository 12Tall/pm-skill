import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { validateBatch } from "../src/project-validation.js";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { RuntimeStore } from "../src/store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const runtimeExamplePath = fileURLToPath(
  new URL("../config/runtime.example.json", import.meta.url),
);

const temporaryDirectories = new Set();
after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

function freshDirectory(prefix = "pm-workload-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function freshProject(prefix = "pm-workload-acceptance-") {
  const parent = freshDirectory(prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function initializeProject(prefix) {
  const project = freshProject(prefix);
  ProjectStore.initialize(project, {
    name: "Synthetic workload acceptance project",
    objective: "Exercise only the published T-003 contract",
  });
  return project;
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function assertThrowsWithout(code, secret, operation) {
  assert.throws(operation, (error) => {
    assert.equal(error?.code, code);
    assert.equal(String(error?.message).includes(secret), false);
    return true;
  });
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "workload-acceptance-tester",
    reason: "synthetic T-003 acceptance action",
    changes,
    ...overrides,
  };
}

function userInput(id, text = `Synthetic user confirmation for ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic acceptance-test user input",
  };
}

function observation(id, text = `Synthetic observation for ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "observation",
    text,
    source: "synthetic acceptance-test observation",
  };
}

function node(id, overrides = {}) {
  return { op: "node.add", id, title: `Synthetic task ${id}`, ...overrides };
}

function propose(id, nodeId, points, rationale = `Estimate rationale for ${id}`) {
  return { op: "workload.propose", id, nodeId, points, rationale };
}

function confirm(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function revoke(id, inputId, reason = `User revoked ${id}`) {
  return { op: "workload.revoke", id, inputId, reason };
}

function applyNext(store, changes, overrides) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function exactKeys(value, expected, path) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${path} has unexpected or missing fields`,
  );
}

function assertProposalShape(value, path = "proposal") {
  exactKeys(
    value,
    [
      "id",
      "nodeId",
      "points",
      "rationale",
      "scope",
      "state",
      "proposedRevision",
      "answerInputId",
      "confirmedRevision",
      "closedRevision",
      "closeReason",
      "closeInputId",
    ],
    path,
  );
  exactKeys(value.scope, ["title", "description", "acceptance"], `${path}.scope`);
}

function workloadTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    return db
      .prepare(`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'pm_project_workload_%'
        ORDER BY name
      `)
      .all()
      .map(({ name }) => name);
  } finally {
    db.close();
  }
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [projectCliPath, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 15000,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function assertCliFailure(result, code) {
  assert.notEqual(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseSingleJsonLine(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  return payload;
}

function runtimeCandidate() {
  return JSON.parse(readFileSync(runtimeExamplePath, "utf8"));
}

function enableWal(project) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    const result = db.prepare("PRAGMA journal_mode = WAL").get();
    assert.equal(String(result.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
}

function concurrentProposer(project, index) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const store = new ProjectStore(process.env.PM_PROJECT_DIR);
    process.send({ type: "ready" });
    process.once("message", () => {
      try {
        const result = store.apply(JSON.parse(process.env.PM_PROJECT_BATCH));
        store.close();
        process.send({ type: "result", result }, () => process.disconnect());
      } catch (error) {
        try { store.close(); } catch {}
        process.send({
          type: "failure",
          code: error?.code ?? null,
          message: error?.message ?? "operation failed",
        }, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT_DIR: project,
      PM_PROJECT_BATCH: JSON.stringify(
        batch(2, [propose(`W-PROCESS-${index}`, "N-RACE", 1, `worker ${index}`)]),
      ),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readyResolve;
  let readyReject;
  let resultResolve;
  let resultReject;
  let reported = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const result = new Promise((resolve, reject) => {
    resultResolve = resolve;
    resultReject = reject;
  });

  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve();
    if (message?.type === "result" || message?.type === "failure") {
      reported = true;
      resultResolve(message);
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    resultReject(error);
  });
  child.on("exit", (code) => {
    if (!reported) {
      const error = new Error(
        `workload worker exited before reporting (${code}): ${stderr}`,
      );
      readyReject(error);
      resultReject(error);
    }
  });
  ready.catch(() => {});
  result.catch(() => {});
  return { child, ready, result };
}

test("queries without the optional extension are exact, read-only, empty-safe, and brief remains unchanged", () => {
  const project = initializeProject("pm-workload-query-no-extension-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [node("N-EMPTY")]);
    const beforeRevision = store.info().revision;
    const beforeHistory = store.history();
    assert.deepEqual(workloadTables(project), []);

    const workload = store.workload("N-EMPTY");
    exactKeys(workload, ["nodeId", "proposal", "confirmed", "effectivePoints"], "workload");
    assert.deepEqual(workload, {
      nodeId: "N-EMPTY",
      proposal: null,
      confirmed: null,
      effectivePoints: null,
    });
    assert.throws(() => store.workload("N-MISSING"), expectCode("NOT_FOUND"));

    const progress = store.progress();
    exactKeys(
      progress,
      [
        "projectId",
        "revision",
        "rootId",
        "status",
        "totalPoints",
        "completedPoints",
        "percentage",
        "knownTotalPoints",
        "knownCompletedPoints",
        "includedLeafIds",
        "cancelledLeafIds",
        "missingWeightIds",
        "scopeConflictIds",
      ],
      "progress",
    );
    assert.equal(progress.projectId, store.info().id);
    assert.equal(progress.revision, beforeRevision);
    assert.equal(progress.rootId, null);
    assert.equal(progress.status, "missing_weights");
    assert.equal(progress.totalPoints, null);
    assert.equal(progress.completedPoints, null);
    assert.equal(progress.percentage, null);
    assert.equal(progress.knownTotalPoints, 0);
    assert.equal(progress.knownCompletedPoints, 0);
    assert.deepEqual(progress.includedLeafIds, ["N-EMPTY"]);
    assert.deepEqual(progress.cancelledLeafIds, []);
    assert.deepEqual(progress.missingWeightIds, ["N-EMPTY"]);
    assert.deepEqual(progress.scopeConflictIds, []);

    exactKeys(
      store.brief(),
      ["project", "counts", "facts", "nodes", "nextQuestion", "truncated"],
      "brief",
    );
    assert.equal(store.info().revision, beforeRevision);
    assert.deepEqual(store.history(), beforeHistory);
    assert.deepEqual(workloadTables(project), []);
  } finally {
    store.close();
  }

  const emptyProject = initializeProject("pm-workload-empty-progress-");
  const emptyStore = new ProjectStore(emptyProject);
  try {
    const result = emptyStore.progress();
    assert.equal(result.status, "empty");
    assert.equal(result.totalPoints, 0);
    assert.equal(result.completedPoints, 0);
    assert.equal(result.percentage, null);
    assert.deepEqual(result.includedLeafIds, []);
    assert.deepEqual(result.cancelledLeafIds, []);
    assert.deepEqual(result.missingWeightIds, []);
    assert.deepEqual(result.scopeConflictIds, []);
    assert.deepEqual(workloadTables(emptyProject), []);
  } finally {
    emptyStore.close();
  }
});

test("workload operations strictly validate points, shapes, dense data objects, and do not disclose rejected text", () => {
  for (const points of [1, 2, 3, 5, 8]) {
    const validated = validateBatch(batch(1, [propose(`W-${points}`, "N-POINTS", points)]));
    assert.equal(validated.changes[0].points, points);
  }
  const normalized = validateBatch(batch(1, [
    propose("W-NORMALIZED", "N-POINTS", 3, "  trimmed rationale  "),
    revoke("W-NORMALIZED", "U-ANSWER", "  trimmed reason  "),
  ]));
  assert.equal(normalized.changes[0].rationale, "trimmed rationale");
  assert.equal(normalized.changes[1].reason, "trimmed reason");

  const secret = "workload-secret-MUST-NOT-LEAK";
  const invalidChanges = [
    propose("W-BAD", "N-POINTS", "3", secret),
    propose("W-BAD", "N-POINTS", 0, secret),
    propose("W-BAD", "N-POINTS", 4, secret),
    propose("W-BAD", "N-POINTS", 13, secret),
    propose("W-BAD", "N-POINTS", NaN, secret),
    propose("W-BAD", "N-POINTS", Infinity, secret),
    propose("bad id", "N-POINTS", 3, secret),
    propose("W-BAD", "bad node id", 3, secret),
    propose("W-BAD", "N-POINTS", new Number(3), secret),
    propose("W-BAD", "N-POINTS", 3, ""),
    propose("W-BAD", "N-POINTS", 3, "x".repeat(4001)),
    { op: "workload.propose", id: "W-BAD", nodeId: "N-POINTS", points: 3 },
    { ...propose("W-BAD", "N-POINTS", 3), unknown: secret },
    { op: "workload.confirm", id: "W-BAD" },
    { ...confirm("W-BAD", "U-ANSWER"), unknown: secret },
    { op: "workload.revoke", id: "W-BAD", inputId: "U-ANSWER" },
    revoke("W-BAD", "U-ANSWER", ""),
    revoke("W-BAD", "U-ANSWER", "x".repeat(4001)),
    { ...revoke("W-BAD", "U-ANSWER"), unknown: secret },
  ];
  for (const change of invalidChanges) {
    assertThrowsWithout("INVALID_ARGUMENT", secret, () =>
      validateBatch(batch(1, [change])),
    );
  }

  const accessorChange = propose("W-ACCESSOR", "N-POINTS", 3);
  let getterCalls = 0;
  Object.defineProperty(accessorChange, "points", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 3;
    },
  });
  assert.throws(
    () => validateBatch(batch(1, [accessorChange])),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(getterCalls, 0);

  const symbolChange = propose("W-SYMBOL", "N-POINTS", 3);
  symbolChange[Symbol("hidden")] = secret;
  assertThrowsWithout("INVALID_ARGUMENT", secret, () =>
    validateBatch(batch(1, [symbolChange])),
  );

  const inheritedChange = Object.create({ inherited: secret });
  Object.assign(inheritedChange, propose("W-INHERITED", "N-POINTS", 3));
  assertThrowsWithout("INVALID_ARGUMENT", secret, () =>
    validateBatch(batch(1, [inheritedChange])),
  );
});

test("a first failed proposal leaves no DDL, data, revision, or audit, and proposal references are strict", () => {
  const project = initializeProject("pm-workload-first-ddl-rollback-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [node("N-LEAF"), userInput("U-USER"), observation("O-TOOL")]);
    const before = store.info();
    const historyBefore = store.history();

    assert.throws(
      () =>
        store.apply(
          batch(before.revision, [
            propose("W-ROLLBACK", "N-LEAF", 3),
            node("N-BAD", { inputId: "U-MISSING" }),
          ]),
        ),
      expectCode("NOT_FOUND"),
    );
    assert.deepEqual(store.info(), before);
    assert.deepEqual(store.history(), historyBefore);
    assert.deepEqual(store.workload("N-LEAF"), {
      nodeId: "N-LEAF",
      proposal: null,
      confirmed: null,
      effectivePoints: null,
    });
    assert.deepEqual(workloadTables(project), []);

    assert.throws(
      () => applyNext(store, [propose("W-MISSING", "N-NOT-THERE", 3)]),
      expectCode("NOT_FOUND"),
    );
    applyNext(store, [node("N-PARENT"), node("N-CHILD", { parentId: "N-PARENT" })]);
    assert.throws(
      () => applyNext(store, [propose("W-PARENT", "N-PARENT", 3)]),
      expectCode("INVALID_STATE"),
    );
    applyNext(store, [{ op: "node.update", id: "N-LEAF", patch: { state: "cancelled" } }]);
    assert.throws(
      () => applyNext(store, [propose("W-CANCELLED", "N-LEAF", 3)]),
      expectCode("INVALID_STATE"),
    );

    applyNext(store, [propose("W-VALID", "N-CHILD", 5)]);
    assert.ok(workloadTables(project).includes("pm_project_workload_schema"));
    assert.throws(
      () => applyNext(store, [propose("W-VALID", "N-CHILD", 5)]),
      expectCode("CONFLICT"),
    );
    assert.throws(
      () => applyNext(store, [confirm("W-VALID", "O-TOOL")]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => applyNext(store, [confirm("W-VALID", "U-MISSING")]),
      expectCode("NOT_FOUND"),
    );
  } finally {
    store.close();
  }
});

test("proposal and confirmation lifecycle uses registration order, keeps old effective weight under a pending candidate, and rejects old candidates", () => {
  const project = initializeProject("pm-workload-lifecycle-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [node("N-LIFE", { description: "Stable scope", acceptance: "Acceptance text" }), userInput("U-YES")]);
    applyNext(store, [propose("W-Z-FIRST", "N-LIFE", 2, "first suggestion")]);
    let value = store.workload("N-LIFE");
    assertProposalShape(value.proposal);
    assert.equal(value.proposal.id, "W-Z-FIRST");
    assert.deepEqual(value.proposal.scope, {
      title: "Synthetic task N-LIFE",
      description: "Stable scope",
      acceptance: "Acceptance text",
    });
    assert.equal(value.proposal.state, "proposed");
    assert.equal(value.proposal.answerInputId, null);
    assert.equal(value.proposal.confirmedRevision, null);
    assert.equal(value.proposal.closedRevision, null);
    assert.equal(value.confirmed, null);
    assert.equal(value.effectivePoints, null);

    const confirmedRevision = store.info().revision + 1;
    applyNext(store, [confirm("W-Z-FIRST", "U-YES")]);
    value = store.workload("N-LIFE");
    assert.equal(value.proposal.id, "W-Z-FIRST");
    assert.equal(value.proposal.state, "confirmed");
    assert.equal(value.proposal.answerInputId, "U-YES");
    assert.equal(value.proposal.confirmedRevision, confirmedRevision);
    assert.equal(value.proposal.closedRevision, null);
    assert.equal(value.confirmed.id, "W-Z-FIRST");
    assert.equal(value.effectivePoints, 2);

    const pendingRevision = store.info().revision + 1;
    applyNext(store, [propose("W-A-SECOND", "N-LIFE", 5, "later despite lexical order")]);
    value = store.workload("N-LIFE");
    assert.equal(value.proposal.id, "W-A-SECOND");
    assert.equal(value.proposal.proposedRevision, pendingRevision);
    assert.equal(value.proposal.state, "proposed");
    assert.equal(value.confirmed.id, "W-Z-FIRST");
    assert.equal(value.effectivePoints, 2);

    assert.throws(
      () => applyNext(store, [confirm("W-Z-FIRST", "U-YES")]),
      expectCode("INVALID_STATE"),
    );
    applyNext(store, [confirm("W-A-SECOND", "U-YES")]);
    value = store.workload("N-LIFE");
    assert.equal(value.proposal.id, "W-A-SECOND");
    assert.equal(value.proposal.state, "confirmed");
    assert.equal(value.confirmed.id, "W-A-SECOND");
    assert.equal(value.effectivePoints, 5);
    assert.throws(
      () => applyNext(store, [confirm("W-A-SECOND", "U-YES")]),
      expectCode("INVALID_STATE"),
    );

    const sameBatchRevision = store.info().revision + 1;
    applyNext(store, [
      propose("W-Z-THIRD", "N-LIFE", 3, "third"),
      propose("W-A-FOURTH", "N-LIFE", 8, "fourth and newest"),
    ]);
    value = store.workload("N-LIFE");
    assert.equal(value.proposal.id, "W-A-FOURTH");
    assert.equal(value.proposal.state, "proposed");
    assert.equal(value.proposal.proposedRevision, sameBatchRevision);
    assert.equal(value.confirmed.id, "W-A-SECOND");
    assert.equal(value.effectivePoints, 5);
    assert.throws(
      () => applyNext(store, [confirm("W-Z-THIRD", "U-YES")]),
      expectCode("INVALID_STATE"),
    );

    const latestHistory = store.history({ after: sameBatchRevision - 1, limit: 1 })[0];
    assert.deepEqual(
      latestHistory.changes.map(({ id }) => id),
      ["W-Z-THIRD", "W-A-FOURTH"],
    );
  } finally {
    store.close();
  }
});

test("revocation preserves immutable history, pending revocation leaves old formal weight, and formal revocation never revives older estimates", () => {
  const project = initializeProject("pm-workload-revoke-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [node("N-REVOKE"), userInput("U-CONFIRM"), userInput("U-REVOKE"), observation("O-REVOKE")]);
    applyNext(store, [propose("W-OLD", "N-REVOKE", 2), confirm("W-OLD", "U-CONFIRM")]);
    applyNext(store, [propose("W-PENDING", "N-REVOKE", 5)]);
    const pendingRevokedAt = store.info().revision + 1;
    applyNext(store, [revoke("W-PENDING", "U-REVOKE", "User rejected pending estimate")]);
    let value = store.workload("N-REVOKE");
    assert.equal(value.proposal.id, "W-PENDING");
    assert.equal(value.proposal.state, "revoked");
    assert.equal(value.proposal.closedRevision, pendingRevokedAt);
    assert.equal(value.proposal.closeReason, "User rejected pending estimate");
    assert.equal(value.proposal.closeInputId, "U-REVOKE");
    assert.equal(value.confirmed.id, "W-OLD");
    assert.equal(value.effectivePoints, 2);

    assert.throws(
      () => applyNext(store, [revoke("W-PENDING", "U-REVOKE", "again")]),
      expectCode("INVALID_STATE"),
    );
    assert.throws(
      () => applyNext(store, [revoke("W-OLD", "O-REVOKE", "tool is not user")]),
      expectCode("INVALID_STATE"),
    );

    applyNext(store, [propose("W-NEW", "N-REVOKE", 3), confirm("W-NEW", "U-CONFIRM")]);
    const formalRevokedAt = store.info().revision + 1;
    applyNext(store, [revoke("W-NEW", "U-REVOKE", "User removed formal estimate")]);
    value = store.workload("N-REVOKE");
    assert.equal(value.proposal.id, "W-NEW");
    assert.equal(value.proposal.state, "revoked");
    assert.equal(value.proposal.answerInputId, "U-CONFIRM");
    assert.equal(value.proposal.closedRevision, formalRevokedAt);
    assert.equal(value.proposal.closeInputId, "U-REVOKE");
    assert.equal(value.confirmed, null);
    assert.equal(value.effectivePoints, null);

    const serializedHistory = JSON.stringify(store.history({ after: 0, limit: 50 }));
    assert.match(serializedHistory, /W-OLD/);
    assert.match(serializedHistory, /W-PENDING/);
    assert.match(serializedHistory, /W-NEW/);
    assert.match(serializedHistory, /U-REVOKE/);
  } finally {
    store.close();
  }
});

test("scope changes, cancellation, and becoming non-leaf invalidate conservatively while ordinary state and moves do not", () => {
  const project = initializeProject("pm-workload-invalidation-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      userInput("U-SCOPE"),
      userInput("U-OTHER"),
      { op: "question.add", id: "Q-STABLE", text: "Synthetic resolved question", inputId: "U-SCOPE" },
      { op: "question.answer", id: "Q-STABLE", answerInputId: "U-SCOPE", decision: "Resolved by synthetic user" },
      node("ROOT-A"),
      node("ROOT-B"),
      node("N-SCOPE", { parentId: "ROOT-A", description: "original", acceptance: "accept" }),
      node("N-TITLE", { title: "Original title" }),
      node("N-ACCEPT", { acceptance: "original acceptance" }),
      node("N-STABLE", { parentId: "ROOT-A", acceptance: "accept" }),
      node("N-CANCEL"),
      node("N-NOT-LEAF"),
      node("N-PRIORITY"),
    ]);
    applyNext(store, [
      propose("W-SCOPE", "N-SCOPE", 3), confirm("W-SCOPE", "U-SCOPE"),
      propose("W-TITLE", "N-TITLE", 2), confirm("W-TITLE", "U-SCOPE"),
      propose("W-ACCEPT", "N-ACCEPT", 3), confirm("W-ACCEPT", "U-SCOPE"),
      propose("W-STABLE", "N-STABLE", 5), confirm("W-STABLE", "U-SCOPE"),
      propose("W-CANCEL", "N-CANCEL", 2), confirm("W-CANCEL", "U-SCOPE"),
      propose("W-NOT-LEAF", "N-NOT-LEAF", 1), confirm("W-NOT-LEAF", "U-SCOPE"),
      propose("W-PRIORITY", "N-PRIORITY", 8), confirm("W-PRIORITY", "U-SCOPE"),
    ]);

    applyNext(store, [{
      op: "node.update",
      id: "N-STABLE",
      patch: {
        parentId: "ROOT-B",
        category: "moved-category",
        state: "in_progress",
        evidence: "not completion evidence yet",
        inputId: "U-OTHER",
        questionIds: ["Q-STABLE"],
      },
    }]);
    let stable = store.workload("N-STABLE");
    assert.equal(stable.confirmed.id, "W-STABLE");
    assert.equal(stable.effectivePoints, 5);
    applyNext(store, [{ op: "node.update", id: "N-STABLE", patch: { state: "blocked" } }]);
    assert.equal(store.workload("N-STABLE").effectivePoints, 5);
    applyNext(store, [{ op: "node.update", id: "N-STABLE", patch: { state: "done", evidence: "verified" } }]);
    assert.equal(store.workload("N-STABLE").effectivePoints, 5);

    applyNext(store, [{ op: "node.update", id: "N-TITLE", patch: { title: "Changed title" } }]);
    assert.equal(store.workload("N-TITLE").proposal.closeReason, "scope_changed");
    assert.equal(store.workload("N-TITLE").confirmed, null);
    applyNext(store, [{ op: "node.update", id: "N-ACCEPT", patch: { acceptance: "changed acceptance" } }]);
    assert.equal(store.workload("N-ACCEPT").proposal.closeReason, "scope_changed");
    assert.equal(store.workload("N-ACCEPT").confirmed, null);

    const scopeClosedAt = store.info().revision + 1;
    applyNext(store, [{ op: "node.update", id: "N-SCOPE", patch: { description: "changed" } }]);
    let scoped = store.workload("N-SCOPE");
    assert.equal(scoped.proposal.state, "invalidated");
    assert.equal(scoped.proposal.closeReason, "scope_changed");
    assert.equal(scoped.proposal.closedRevision, scopeClosedAt);
    assert.equal(scoped.confirmed, null);
    assert.equal(scoped.effectivePoints, null);
    applyNext(store, [{ op: "node.update", id: "N-SCOPE", patch: { description: "original" } }]);
    scoped = store.workload("N-SCOPE");
    assert.equal(scoped.proposal.state, "invalidated");
    assert.equal(scoped.confirmed, null);

    const cancelClosedAt = store.info().revision + 1;
    applyNext(store, [{ op: "node.update", id: "N-CANCEL", patch: { state: "cancelled" } }]);
    const cancelled = store.workload("N-CANCEL");
    assert.equal(cancelled.proposal.state, "invalidated");
    assert.equal(cancelled.proposal.closeReason, "cancelled");
    assert.equal(cancelled.proposal.closedRevision, cancelClosedAt);
    applyNext(store, [{ op: "node.update", id: "N-CANCEL", patch: { state: "planned" } }]);
    assert.equal(store.workload("N-CANCEL").confirmed, null);

    const nonLeafClosedAt = store.info().revision + 1;
    applyNext(store, [node("N-CHILD", { parentId: "N-NOT-LEAF" })]);
    const nonLeaf = store.workload("N-NOT-LEAF");
    assert.equal(nonLeaf.proposal.state, "invalidated");
    assert.equal(nonLeaf.proposal.closeReason, "not_leaf");
    assert.equal(nonLeaf.proposal.closedRevision, nonLeafClosedAt);
    applyNext(store, [{ op: "node.update", id: "N-CHILD", patch: { parentId: "ROOT-A" } }]);
    assert.equal(store.workload("N-NOT-LEAF").confirmed, null);

    applyNext(store, [
      node("N-PRIORITY-CHILD", { parentId: "N-PRIORITY" }),
      { op: "node.update", id: "N-PRIORITY", patch: { state: "cancelled" } },
    ]);
    const priority = store.workload("N-PRIORITY");
    assert.equal(priority.proposal.state, "invalidated");
    assert.equal(priority.proposal.closeReason, "not_leaf");
  } finally {
    store.close();
  }
});

test("final batch state controls invalidation, and a new proposal or confirmation that is invalid at commit rolls back the whole batch", () => {
  const project = initializeProject("pm-workload-final-state-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [userInput("U-FINAL"), node("N-FINAL", { description: "original" }), node("N-NEW")]);
    applyNext(store, [propose("W-FINAL", "N-FINAL", 3), confirm("W-FINAL", "U-FINAL")]);

    applyNext(store, [
      { op: "node.update", id: "N-FINAL", patch: { title: "temporary title", state: "cancelled" } },
      { op: "node.update", id: "N-FINAL", patch: { title: "Synthetic task N-FINAL", state: "planned" } },
    ]);
    assert.equal(store.workload("N-FINAL").confirmed.id, "W-FINAL");

    applyNext(store, [propose("W-PENDING-FINAL", "N-NEW", 2)]);
    applyNext(store, [
      { op: "node.update", id: "N-NEW", patch: { description: "temporary" } },
      { op: "node.update", id: "N-NEW", patch: { description: "" } },
      confirm("W-PENDING-FINAL", "U-FINAL"),
    ]);
    assert.equal(store.workload("N-NEW").confirmed.id, "W-PENDING-FINAL");

    const beforeInvalidProposal = store.info();
    assert.throws(
      () =>
        applyNext(store, [
          node("N-ROLLBACK-PROPOSE"),
          propose("W-ROLLBACK-PROPOSE", "N-ROLLBACK-PROPOSE", 5),
          node("N-ROLLBACK-CHILD", { parentId: "N-ROLLBACK-PROPOSE" }),
        ]),
      expectCode("INVALID_STATE"),
    );
    assert.deepEqual(store.info(), beforeInvalidProposal);
    assert.throws(() => store.workload("N-ROLLBACK-PROPOSE"), expectCode("NOT_FOUND"));

    applyNext(store, [node("N-ROLLBACK-CONFIRM"), propose("W-ROLLBACK-CONFIRM", "N-ROLLBACK-CONFIRM", 1)]);
    const beforeInvalidConfirm = store.info();
    assert.throws(
      () =>
        applyNext(store, [
          confirm("W-ROLLBACK-CONFIRM", "U-FINAL"),
          { op: "node.update", id: "N-ROLLBACK-CONFIRM", patch: { acceptance: "changed after confirmation" } },
        ]),
      expectCode("INVALID_STATE"),
    );
    assert.deepEqual(store.info(), beforeInvalidConfirm);
    const pending = store.workload("N-ROLLBACK-CONFIRM");
    assert.equal(pending.proposal.state, "proposed");
    assert.equal(pending.confirmed, null);
  } finally {
    store.close();
  }
});

test("progress deduplicates leaves, counts only done confirmed work, reports missing weights, and rounds ready percentages", () => {
  const project = initializeProject("pm-workload-progress-ready-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      userInput("U-PROGRESS"),
      node("ROOT"),
      node("GROUP", { parentId: "ROOT" }),
      node("L-A", { parentId: "GROUP", state: "done", acceptance: "accepted", evidence: "verified" }),
      node("L-B", { parentId: "GROUP", state: "in_progress", acceptance: "accepted" }),
      node("L-C", { parentId: "ROOT" }),
    ]);
    applyNext(store, [
      propose("W-A", "L-A", 1), confirm("W-A", "U-PROGRESS"),
      propose("W-B", "L-B", 2), confirm("W-B", "U-PROGRESS"),
    ]);

    let result = store.progress({ rootId: "ROOT" });
    assert.equal(result.status, "missing_weights");
    assert.equal(result.totalPoints, null);
    assert.equal(result.completedPoints, null);
    assert.equal(result.percentage, null);
    assert.equal(result.knownTotalPoints, 3);
    assert.equal(result.knownCompletedPoints, 1);
    assert.deepEqual(result.includedLeafIds, ["L-A", "L-B", "L-C"]);
    assert.equal(new Set(result.includedLeafIds).size, result.includedLeafIds.length);
    assert.deepEqual(result.cancelledLeafIds, []);
    assert.deepEqual(result.missingWeightIds, ["L-C"]);
    assert.deepEqual(result.scopeConflictIds, []);

    applyNext(store, [propose("W-C", "L-C", 3), confirm("W-C", "U-PROGRESS")]);
    result = store.progress({ rootId: "ROOT" });
    assert.equal(result.status, "ready");
    assert.equal(result.totalPoints, 6);
    assert.equal(result.completedPoints, 1);
    assert.equal(result.percentage, 16.67);
    assert.equal(result.knownTotalPoints, 6);
    assert.equal(result.knownCompletedPoints, 1);

    const forest = store.progress();
    assert.deepEqual(forest.includedLeafIds, ["L-A", "L-B", "L-C"]);
    assert.equal(forest.totalPoints, 6);
    assert.equal(forest.completedPoints, 1);
    assert.equal(forest.percentage, 16.67);
    assert.throws(() => store.progress({ rootId: "NOPE" }), expectCode("NOT_FOUND"));
    for (const invalid of [null, [], { rootId: 1 }, { extra: null }]) {
      assert.throws(() => store.progress(invalid), expectCode("INVALID_ARGUMENT"));
    }
  } finally {
    store.close();
  }
});

test("cancelled leaves are excluded, empty and all-cancelled scopes are not percentages, and parent weights never fill child gaps", () => {
  const cancelledProject = initializeProject("pm-workload-progress-cancelled-");
  const cancelledStore = new ProjectStore(cancelledProject);
  try {
    applyNext(cancelledStore, [node("C-A", { state: "cancelled" }), node("C-B", { state: "cancelled" })]);
    const result = cancelledStore.progress();
    assert.equal(result.status, "empty");
    assert.equal(result.totalPoints, 0);
    assert.equal(result.completedPoints, 0);
    assert.equal(result.percentage, null);
    assert.deepEqual(result.includedLeafIds, []);
    assert.deepEqual(result.cancelledLeafIds, ["C-A", "C-B"]);
    assert.deepEqual(result.missingWeightIds, []);
    assert.deepEqual(result.scopeConflictIds, []);
  } finally {
    cancelledStore.close();
  }

  const parentProject = initializeProject("pm-workload-parent-no-double-count-");
  const parentStore = new ProjectStore(parentProject);
  try {
    applyNext(parentStore, [userInput("U-PARENT"), node("PARENT")]);
    applyNext(parentStore, [propose("W-PARENT", "PARENT", 8), confirm("W-PARENT", "U-PARENT")]);
    applyNext(parentStore, [node("CHILD", { parentId: "PARENT" })]);
    const workload = parentStore.workload("PARENT");
    assert.equal(workload.proposal.state, "invalidated");
    assert.equal(workload.proposal.closeReason, "not_leaf");
    const progress = parentStore.progress({ rootId: "PARENT" });
    assert.equal(progress.status, "missing_weights");
    assert.equal(progress.knownTotalPoints, 0);
    assert.deepEqual(progress.includedLeafIds, ["CHILD"]);
    assert.deepEqual(progress.missingWeightIds, ["CHILD"]);
  } finally {
    parentStore.close();
  }
});

test("a cancelled ancestor creates scope_conflict even outside the requested subtree and does not silently cancel descendants", () => {
  const project = initializeProject("pm-workload-scope-conflict-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      userInput("U-CONFLICT"),
      node("A-CANCELLED"),
      node("B-BRANCH", { parentId: "A-CANCELLED" }),
      node("C-LEAF", { parentId: "B-BRANCH", state: "done", acceptance: "accepted", evidence: "verified" }),
      node("D-NORMAL"),
      node("E-CANCELLED-LEAF", { state: "cancelled" }),
      node("F-MISSING"),
    ]);
    applyNext(store, [
      propose("W-C", "C-LEAF", 3), confirm("W-C", "U-CONFLICT"),
      propose("W-D", "D-NORMAL", 2), confirm("W-D", "U-CONFLICT"),
    ]);
    applyNext(store, [{ op: "node.update", id: "A-CANCELLED", patch: { state: "cancelled" } }]);

    const forest = store.progress();
    assert.equal(forest.status, "scope_conflict");
    assert.equal(forest.totalPoints, null);
    assert.equal(forest.completedPoints, null);
    assert.equal(forest.percentage, null);
    assert.equal(forest.knownTotalPoints, 2);
    assert.equal(forest.knownCompletedPoints, 0);
    assert.deepEqual(forest.includedLeafIds, ["D-NORMAL", "F-MISSING"]);
    assert.deepEqual(forest.cancelledLeafIds, ["E-CANCELLED-LEAF"]);
    assert.deepEqual(forest.scopeConflictIds, ["C-LEAF"]);
    assert.deepEqual(forest.missingWeightIds, ["F-MISSING"]);

    const subtree = store.progress({ rootId: "C-LEAF" });
    assert.equal(subtree.status, "scope_conflict");
    assert.deepEqual(subtree.includedLeafIds, []);
    assert.deepEqual(subtree.cancelledLeafIds, []);
    assert.deepEqual(subtree.scopeConflictIds, ["C-LEAF"]);
    assert.equal(store.tree({ rootId: "C-LEAF" })[0].state, "done");
    assert.equal(store.workload("C-LEAF").effectivePoints, 3);
  } finally {
    store.close();
  }
});

test("pending, revoked, invalidated, and externally stale estimates do not fill progress gaps or get repaired by queries", () => {
  const project = initializeProject("pm-workload-read-recheck-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      userInput("U-RECHECK"),
      node("N-EXTERNAL", { title: "Original external scope" }),
      node("N-PENDING"),
      node("N-REVOKED"),
      node("N-INVALIDATED"),
    ]);
    applyNext(store, [
      propose("W-EXTERNAL", "N-EXTERNAL", 1), confirm("W-EXTERNAL", "U-RECHECK"),
      propose("W-PENDING", "N-PENDING", 2),
      propose("W-REVOKED", "N-REVOKED", 3), revoke("W-REVOKED", "U-RECHECK", "Synthetic user withdrawal"),
      propose("W-INVALIDATED", "N-INVALIDATED", 5), confirm("W-INVALIDATED", "U-RECHECK"),
    ]);
    applyNext(store, [{ op: "node.update", id: "N-INVALIDATED", patch: { description: "changed" } }]);

    const revisionBeforeExternalWrite = store.info().revision;
    const historyBeforeExternalWrite = store.history();
    const db = new DatabaseSync(projectDatabasePath(project));
    db.prepare("UPDATE pm_project_nodes SET title = ? WHERE id = ?").run(
      "Changed by a synthetic old client",
      "N-EXTERNAL",
    );
    db.close();

    const stale = store.workload("N-EXTERNAL");
    assert.equal(stale.proposal.id, "W-EXTERNAL");
    assert.equal(stale.proposal.state, "confirmed");
    assert.equal(stale.confirmed, null);
    assert.equal(stale.effectivePoints, null);

    const progress = store.progress();
    assert.equal(progress.status, "missing_weights");
    assert.equal(progress.knownTotalPoints, 0);
    assert.deepEqual(progress.missingWeightIds, [
      "N-EXTERNAL",
      "N-INVALIDATED",
      "N-PENDING",
      "N-REVOKED",
    ]);
    assert.equal(store.info().revision, revisionBeforeExternalWrite);
    assert.deepEqual(store.history(), historyBeforeExternalWrite);

    const verify = new DatabaseSync(projectDatabasePath(project));
    assert.equal(
      verify.prepare("SELECT state FROM pm_project_workload_proposals WHERE id = ?").get("W-EXTERNAL").state,
      "confirmed",
    );
    verify.close();
  } finally {
    store.close();
  }
});

test("workload extension creation preserves runtime and unrelated tables in the shared project database", () => {
  const project = freshProject("pm-workload-shared-database-");
  const dbPath = join(project, ".pm", "project.sqlite");
  const runtime = new RuntimeStore(dbPath);
  const runtimeProfile = runtime.propose(runtimeCandidate());
  runtime.close();

  let db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE unrelated_workload_data (value TEXT NOT NULL)");
  db.prepare("INSERT INTO unrelated_workload_data (value) VALUES (?)").run("keep-me");
  db.close();

  ProjectStore.initialize(project, {
    name: "Shared synthetic database",
    objective: "Preserve runtime and unrelated owners",
  });
  const store = new ProjectStore(project);
  try {
    applyNext(store, [node("N-SHARED"), userInput("U-SHARED")]);
    applyNext(store, [propose("W-SHARED", "N-SHARED", 3), confirm("W-SHARED", "U-SHARED")]);
    assert.equal(store.workload("N-SHARED").effectivePoints, 3);
  } finally {
    store.close();
  }

  const verifyRuntime = new RuntimeStore(dbPath);
  assert.deepEqual(verifyRuntime.get(), runtimeProfile);
  assert.equal(verifyRuntime.history().length, 1);
  verifyRuntime.close();
  db = new DatabaseSync(dbPath);
  assert.equal(db.prepare("SELECT value FROM unrelated_workload_data").get().value, "keep-me");
  db.close();
});

test("workload writes are atomic with audit and stale revisions, including rollback of first DDL on audit failure", () => {
  const project = initializeProject("pm-workload-audit-atomic-");
  const setup = new ProjectStore(project);
  applyNext(setup, [node("N-AUDIT")]);
  setup.close();

  const db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TRIGGER pm_workload_acceptance_fail_history
    BEFORE INSERT ON pm_project_history
    BEGIN
      SELECT RAISE(ABORT, 'forced synthetic workload audit failure');
    END
  `);
  db.close();

  const store = new ProjectStore(project);
  try {
    const before = store.info();
    const historyBefore = store.history();
    assert.throws(() => applyNext(store, [propose("W-AUDIT", "N-AUDIT", 3)]));
    assert.deepEqual(store.info(), before);
    assert.deepEqual(store.history(), historyBefore);
    assert.deepEqual(workloadTables(project), []);
  } finally {
    store.close();
  }

  const cleanup = new DatabaseSync(projectDatabasePath(project));
  cleanup.exec("DROP TRIGGER pm_workload_acceptance_fail_history");
  cleanup.close();

  const first = new ProjectStore(project);
  const stale = new ProjectStore(project);
  try {
    assert.deepEqual(first.apply(batch(2, [propose("W-AUDIT", "N-AUDIT", 3)])), {
      revision: 3,
      applied: 1,
    });
    const event = first.history({ after: 2, limit: 1 })[0];
    assert.equal(event.revision, 3);
    assert.equal(event.actor, "workload-acceptance-tester");
    assert.equal(event.reason, "synthetic T-003 acceptance action");
    assert.deepEqual(event.changes, [propose("W-AUDIT", "N-AUDIT", 3)]);
    assert.throws(
      () => stale.apply(batch(2, [propose("W-STALE", "N-AUDIT", 5)])),
      expectCode("STALE_REVISION"),
    );
    assert.equal(first.workload("N-AUDIT").proposal.id, "W-AUDIT");
    assert.equal(first.info().revision, 3);
    assert.equal(first.history().length, 3);
  } finally {
    first.close();
    stale.close();
  }
});

test(
  "separate processes competing on one workload revision produce one commit and stale losers",
  { timeout: 15000 },
  async (t) => {
    const project = initializeProject("pm-workload-process-race-");
    const setup = new ProjectStore(project);
    applyNext(setup, [node("N-RACE")]);
    setup.close();

    const workers = Array.from({ length: 5 }, (_, index) =>
      concurrentProposer(project, index + 1),
    );
    t.after(() => {
      for (const { child } of workers) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    });

    await Promise.all(workers.map(({ ready }) => ready));
    for (const { child } of workers) child.send("go");
    const results = await Promise.all(workers.map(({ result }) => result));
    const successes = results.filter(({ type }) => type === "result");
    const failures = results.filter(({ type }) => type === "failure");
    assert.equal(successes.length, 1);
    assert.deepEqual(successes[0].result, { revision: 3, applied: 1 });
    assert.equal(failures.length, 4);
    assert.deepEqual(new Set(failures.map(({ code }) => code)), new Set(["STALE_REVISION"]));

    const verify = new ProjectStore(project);
    try {
      assert.equal(verify.info().revision, 3);
      assert.equal(verify.history().length, 3);
      assert.match(verify.workload("N-RACE").proposal.id, /^W-PROCESS-/);
    } finally {
      verify.close();
    }
  },
);

test("progress reads one WAL snapshot across project, tree, and workload SELECTs, and query exceptions release transactions", () => {
  const project = initializeProject("pm-workload-wal-snapshot-");
  const setup = new ProjectStore(project);
  applyNext(setup, [userInput("U-WAL"), node("N-OLD", { state: "done", acceptance: "accepted", evidence: "verified" })]);
  applyNext(setup, [propose("W-OLD", "N-OLD", 2), confirm("W-OLD", "U-WAL")]);
  setup.close();
  enableWal(project);

  const reader = new ProjectStore(project);
  const writer = new ProjectStore(project);
  const originalPrepare = DatabaseSync.prototype.prepare;
  let sawNodeSelect = false;
  let injected = false;
  DatabaseSync.prototype.prepare = function workloadSnapshotInjection(sql, ...args) {
    const text = String(sql);
    if (/\bFROM\s+pm_project_nodes\b/i.test(text) && /^\s*SELECT/i.test(text)) {
      sawNodeSelect = true;
    } else if (
      !injected &&
      sawNodeSelect &&
      /\bpm_project_workload_/i.test(text) &&
      /^\s*SELECT/i.test(text)
    ) {
      injected = true;
      DatabaseSync.prototype.prepare = originalPrepare;
      applyNext(writer, [
        node("N-NEW"),
        propose("W-NEW", "N-NEW", 5),
        confirm("W-NEW", "U-WAL"),
      ]);
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    const result = reader.progress();
    assert.equal(injected, true, "expected a writer commit between progress SELECTs");
    assert.equal(result.revision, 3);
    assert.deepEqual(result.includedLeafIds, ["N-OLD"]);
    assert.equal(result.totalPoints, 2);
    assert.equal(result.completedPoints, 2);
    assert.equal(result.percentage, 100);
    assert.equal(writer.info().revision, 4);
    assert.deepEqual(writer.progress().includedLeafIds, ["N-NEW", "N-OLD"]);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    reader.close();
    writer.close();
  }

  const exceptionStore = new ProjectStore(project);
  let faultInjected = false;
  DatabaseSync.prototype.prepare = function workloadReadFailure(sql, ...args) {
    const text = String(sql);
    if (!faultInjected && /\bpm_project_workload_/i.test(text) && /^\s*SELECT/i.test(text)) {
      faultInjected = true;
      throw new Error("forced synthetic workload read failure");
    }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  try {
    assert.throws(() => exceptionStore.progress(), /forced synthetic workload read failure/);
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  try {
    assert.equal(faultInjected, true);
    assert.equal(exceptionStore.info().revision, 4);
    assert.equal(exceptionStore.progress().status, "ready");
    assert.equal(applyNext(exceptionStore, [node("N-AFTER-ERROR")]).revision, 5);
  } finally {
    exceptionStore.close();
  }
});

test("malformed and future optional schemas are rejected without repair, including stores opened before the schema appears", () => {
  const orphanProject = initializeProject("pm-workload-schema-orphan-");
  let db = new DatabaseSync(projectDatabasePath(orphanProject));
  db.exec("CREATE TABLE pm_project_workload_orphan (value TEXT)");
  db.close();
  assert.throws(() => new ProjectStore(orphanProject), expectCode("INVALID_STATE"));

  const incompleteProject = initializeProject("pm-workload-schema-incomplete-");
  db = new DatabaseSync(projectDatabasePath(incompleteProject));
  db.exec(`
    CREATE TABLE pm_project_workload_schema (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO pm_project_workload_schema (id, version) VALUES (1, 1);
  `);
  db.close();
  assert.throws(() => new ProjectStore(incompleteProject), expectCode("INVALID_STATE"));

  const futureProject = initializeProject("pm-workload-schema-future-");
  db = new DatabaseSync(projectDatabasePath(futureProject));
  db.exec(`
    CREATE TABLE pm_project_workload_schema (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO pm_project_workload_schema (id, version) VALUES (1, 99);
    CREATE TABLE unrelated_workload_guard (value TEXT NOT NULL);
    INSERT INTO unrelated_workload_guard (value) VALUES ('keep-me');
  `);
  db.close();
  assert.throws(
    () => new ProjectStore(futureProject),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  db = new DatabaseSync(projectDatabasePath(futureProject));
  assert.equal(db.prepare("SELECT version FROM pm_project_workload_schema WHERE id=1").get().version, 99);
  assert.equal(db.prepare("SELECT value FROM unrelated_workload_guard").get().value, "keep-me");
  db.close();

  const partialPreopenedProject = initializeProject("pm-workload-schema-partial-preopened-");
  const partialPreopened = new ProjectStore(partialPreopenedProject);
  db = new DatabaseSync(projectDatabasePath(partialPreopenedProject));
  db.exec("CREATE TABLE pm_project_workload_orphan (value TEXT)");
  db.close();
  try {
    assert.throws(() => partialPreopened.progress(), expectCode("INVALID_STATE"));
    assert.throws(
      () => partialPreopened.apply(batch(1, [node("N-NEVER")])),
      expectCode("INVALID_STATE"),
    );
  } finally {
    partialPreopened.close();
  }

  const preopenedProject = initializeProject("pm-workload-schema-preopened-");
  const preopened = new ProjectStore(preopenedProject);
  db = new DatabaseSync(projectDatabasePath(preopenedProject));
  db.exec(`
    CREATE TABLE pm_project_workload_schema (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO pm_project_workload_schema (id, version) VALUES (1, 99);
  `);
  db.close();
  try {
    assert.throws(() => preopened.progress(), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(() => preopened.workload("ANY-ID"), expectCode("UNSUPPORTED_SCHEMA_VERSION"));
    assert.throws(
      () => preopened.apply(batch(1, [node("N-NEVER")])),
      expectCode("UNSUPPORTED_SCHEMA_VERSION"),
    );
  } finally {
    preopened.close();
  }

  const initializeGuard = freshProject("pm-workload-schema-init-guard-");
  mkdirSync(join(initializeGuard, ".pm"));
  db = new DatabaseSync(join(initializeGuard, ".pm", "project.sqlite"));
  db.exec(`
    CREATE TABLE pm_project_workload_schema (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO pm_project_workload_schema (id, version) VALUES (1, 99);
  `);
  db.close();
  assert.throws(
    () => ProjectStore.initialize(initializeGuard, { name: "must not overwrite", objective: "future extension" }),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  db = new DatabaseSync(join(initializeGuard, ".pm", "project.sqlite"));
  assert.equal(db.prepare("SELECT version FROM pm_project_workload_schema WHERE id=1").get().version, 99);
  db.close();
});

test("workload and progress methods are closed with the store", () => {
  const project = initializeProject("pm-workload-closed-");
  const store = new ProjectStore(project);
  store.close();
  store.close();
  assert.throws(() => store.workload("N-CLOSED"), expectCode("CLOSED"));
  assert.throws(() => store.progress(), expectCode("CLOSED"));
});

test("CLI workload/progress are strict one-line JSON, prevalidate before opening, and support Chinese paths with spaces", () => {
  const absent = freshProject("pm-workload-cli-absent-");
  const invalidFile = join(freshDirectory("pm-workload-cli-files-"), "invalid.json");
  const secret = "cli-workload-secret-MUST-NOT-LEAK";
  writeFileSync(
    invalidFile,
    JSON.stringify({
      ...batch(1, [{ ...propose("W-CLI-BAD", "N-CLI", 3), privateToken: secret }]),
    }),
  );
  const invalidApply = runCli(["apply", "--project", absent, "--file", invalidFile]);
  assertCliFailure(invalidApply, "INVALID_ARGUMENT");
  assert.equal(invalidApply.stderr.includes(secret), false);
  assert.equal(existsSync(join(absent, ".pm")), false);

  const missingQuery = runCli(["progress", "--project", absent]);
  assertCliFailure(missingQuery, "NOT_INITIALIZED");
  assert.equal(existsSync(join(absent, ".pm")), false);

  const strictCases = [
    ["workload", "--project", absent],
    ["workload", "--project", absent, "--id"],
    ["workload", "--project", absent, "--id", "N", "--id", "N"],
    ["workload", "--project", absent, "--id", "N", "--root", "N"],
    ["progress", "--project", absent, "--root"],
    ["progress", "--project", absent, "--root", "N", "--root", "N"],
    ["progress", "--project", absent, "--id", "N"],
    ["progress", "--project", absent, "extra"],
  ];
  for (const args of strictCases) assertCliFailure(runCli(args), "INVALID_ARGUMENT");
  assert.equal(existsSync(join(absent, ".pm")), false);

  const parent = freshDirectory("pm-workload-cli-unicode-");
  const project = join(parent, "中文 项目 空格");
  mkdirSync(project);
  let result = runCli([
    "init",
    "--project",
    project,
    "--name",
    "中文工作量项目",
    "--objective",
    "用户文本可合法包含 confirmed、cancelled、progress 和空格",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseSingleJsonLine(result.stdout).revision, 1);

  const applyFile = join(parent, "工作量 批次.json");
  writeFileSync(
    applyFile,
    JSON.stringify(
      batch(1, [
        userInput("U-CLI", "用户确认 3 点；原文包含 proposed 和 done 也应合法"),
        node("N-CLI", { title: "中文 叶子任务", acceptance: "明确验收" }),
        propose("W-CLI", "N-CLI", 3, "综合实现、测试和联调"),
        confirm("W-CLI", "U-CLI"),
      ]),
    ),
  );
  result = runCli(["apply", "--project", project, "--file", applyFile]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(parseSingleJsonLine(result.stdout), { revision: 2, applied: 4 });

  result = runCli(["workload", "--project", project, "--id", "N-CLI"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const workload = parseSingleJsonLine(result.stdout);
  exactKeys(workload, ["nodeId", "proposal", "confirmed", "effectivePoints"], "CLI workload");
  assert.equal(workload.nodeId, "N-CLI");
  assert.equal(workload.effectivePoints, 3);

  result = runCli(["progress", "--project", project]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const progress = parseSingleJsonLine(result.stdout);
  assert.equal(progress.status, "ready");
  assert.equal(progress.totalPoints, 3);
  assert.equal(progress.completedPoints, 0);
  assert.equal(progress.percentage, 0);

  result = runCli(["progress", "--project", project, "--root", "N-CLI"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseSingleJsonLine(result.stdout).rootId, "N-CLI");

  const help = runCli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  const helpPayload = parseSingleJsonLine(help.stdout);
  assert.equal(typeof helpPayload.commands.workload, "string");
  assert.equal(typeof helpPayload.commands.progress, "string");
});

test("LIKE-shaped unrelated tables remain untouched while case-insensitive reserved-prefix damage and future schemas are rejected", () => {
  const unrelatedProject = initializeProject("pm-workload-prefix-unrelated-");
  let db = new DatabaseSync(projectDatabasePath(unrelatedProject));
  db.exec(`
    CREATE TABLE pmXprojectXworkloadXnotes (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO pmXprojectXworkloadXnotes (id, value)
    VALUES (1, 'unrelated synthetic data');
  `);
  const unrelatedSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("pmXprojectXworkloadXnotes").sql;
  db.close();

  const unrelatedStore = new ProjectStore(unrelatedProject);
  try {
    assert.equal(unrelatedStore.progress().status, "empty");
    applyNext(unrelatedStore, [node("N-PREFIX-SAFE")]);
    const progress = unrelatedStore.progress();
    assert.equal(progress.status, "missing_weights");
    assert.equal(progress.percentage, null);
    assert.deepEqual(progress.missingWeightIds, ["N-PREFIX-SAFE"]);
  } finally {
    unrelatedStore.close();
  }

  db = new DatabaseSync(projectDatabasePath(unrelatedProject));
  assert.equal(
    db.prepare("SELECT value FROM pmXprojectXworkloadXnotes WHERE id = 1").get().value,
    "unrelated synthetic data",
  );
  assert.equal(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("pmXprojectXworkloadXnotes").sql,
    unrelatedSql,
  );
  assert.deepEqual(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_workload_")),
    [],
  );
  db.close();

  const malformedProject = initializeProject("pm-workload-prefix-uppercase-malformed-");
  db = new DatabaseSync(projectDatabasePath(malformedProject));
  db.exec(`
    CREATE TABLE PM_PROJECT_WORKLOAD_ORPHAN (
      value TEXT NOT NULL
    );
    INSERT INTO PM_PROJECT_WORKLOAD_ORPHAN (value) VALUES ('preserve malformed data');
  `);
  db.close();
  assert.throws(() => new ProjectStore(malformedProject), expectCode("INVALID_STATE"));
  db = new DatabaseSync(projectDatabasePath(malformedProject));
  assert.equal(
    db.prepare("SELECT value FROM PM_PROJECT_WORKLOAD_ORPHAN").get().value,
    "preserve malformed data",
  );
  db.close();

  const futureProject = initializeProject("pm-workload-prefix-mixedcase-future-");
  db = new DatabaseSync(projectDatabasePath(futureProject));
  db.exec(`
    CREATE TABLE Pm_PrOjEcT_WoRkLoAd_ScHeMa (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL
    );
    INSERT INTO Pm_PrOjEcT_WoRkLoAd_ScHeMa (id, version) VALUES (1, 99);
  `);
  db.close();
  assert.throws(
    () => new ProjectStore(futureProject),
    expectCode("UNSUPPORTED_SCHEMA_VERSION"),
  );
  db = new DatabaseSync(projectDatabasePath(futureProject));
  assert.equal(
    db.prepare("SELECT version FROM Pm_PrOjEcT_WoRkLoAd_ScHeMa WHERE id = 1").get().version,
    99,
  );
  db.close();
});

test("Unicode case folding outside SQLite ASCII identifier rules does not create a reserved workload prefix", () => {
  const project = initializeProject("pm-workload-prefix-unicode-kelvin-");
  const unicodeTable = "pm_project_wor\u212Aload_notes";
  const asciiAlias = "pm_project_workload_notes";
  const reservedPrefix = "pm_project_workload_";
  let db = new DatabaseSync(projectDatabasePath(project));
  db.exec(`
    CREATE TABLE "pm_project_wor\u212Aload_notes" (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO "pm_project_wor\u212Aload_notes" (id, value)
    VALUES (1, 'unrelated Unicode synthetic data');
  `);
  const originalSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(unicodeTable).sql;
  assert.equal(unicodeTable.toLowerCase(), asciiAlias);
  assert.equal(
    db.prepare(`
      SELECT COUNT(*) AS count
      FROM sqlite_master
      WHERE type = 'table' AND name = ? COLLATE NOCASE
    `).get(asciiAlias).count,
    0,
    "SQLite NOCASE must not fold U+212A Kelvin sign to ASCII k",
  );
  assert.throws(
    () => db.prepare("SELECT value FROM pm_project_workload_notes").get(),
    /no such table/i,
  );
  db.close();

  const store = new ProjectStore(project);
  try {
    assert.equal(store.progress().status, "empty");
    assert.throws(
      () => store.workload("N-UNICODE-MISSING"),
      expectCode("NOT_FOUND"),
    );
    applyNext(store, [node("N-UNICODE-PREFIX-SAFE")]);
    const progress = store.progress();
    assert.equal(progress.status, "missing_weights");
    assert.deepEqual(progress.missingWeightIds, ["N-UNICODE-PREFIX-SAFE"]);
    assert.deepEqual(store.workload("N-UNICODE-PREFIX-SAFE"), {
      nodeId: "N-UNICODE-PREFIX-SAFE",
      proposal: null,
      confirmed: null,
      effectivePoints: null,
    });
  } finally {
    store.close();
  }

  db = new DatabaseSync(projectDatabasePath(project));
  assert.equal(
    db.prepare(`SELECT value FROM "pm_project_wor\u212Aload_notes" WHERE id = 1`)
      .get().value,
    "unrelated Unicode synthetic data",
  );
  assert.equal(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(unicodeTable).sql,
    originalSql,
  );
  assert.deepEqual(
    db.prepare(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND substr(name, 1, length(?)) = ? COLLATE NOCASE
      ORDER BY name
    `).all(reservedPrefix, reservedPrefix),
    [],
  );
  db.close();
});

test("progress rounds exact half-hundredths from safe integer points without changing null, zero, or one-hundred behavior", () => {
  const emptyProject = initializeProject("pm-workload-rounding-empty-");
  const emptyStore = new ProjectStore(emptyProject);
  try {
    const empty = emptyStore.progress();
    assert.equal(empty.status, "empty");
    assert.equal(empty.percentage, null);
  } finally {
    emptyStore.close();
  }

  const project = initializeProject("pm-workload-rounding-exact-");
  const store = new ProjectStore(project);
  try {
    const specifications = [];
    const addGroup = (label, points, count, stage) => {
      for (let index = 1; index <= count; index += 1) {
        specifications.push({
          id: `R-${label}-${String(index).padStart(2, "0")}`,
          points,
          stage,
        });
      }
    };

    addGroup("BASE8", 8, 7, "base");
    addGroup("BASE1", 1, 1, "base");
    addGroup("STEP69-8", 8, 1, "to69");
    addGroup("STEP69-3", 3, 1, "to69");
    addGroup("STEP69-1", 1, 1, "to69");
    addGroup("STEP113-8", 8, 5, "to113");
    addGroup("STEP113-3", 3, 1, "to113");
    addGroup("STEP113-1", 1, 1, "to113");
    addGroup("STEP139-8", 8, 3, "to139");
    addGroup("STEP139-2", 2, 1, "to139");
    addGroup("STEP163-8", 8, 3, "to163");
    addGroup("REST8", 8, 79, "rest");
    addGroup("REST5", 5, 1, "rest");

    assert.equal(specifications.length, 105);
    assert.equal(
      specifications.reduce((sum, specification) => sum + specification.points, 0),
      800,
    );

    applyNext(store, [
      userInput("U-ROUNDING", "Synthetic user confirms all exact-rounding estimates"),
      ...specifications.map(({ id }) =>
        node(id, { acceptance: "Synthetic acceptance for exact rounding" }),
      ),
    ]);

    const missing = store.progress();
    assert.equal(missing.status, "missing_weights");
    assert.equal(missing.totalPoints, null);
    assert.equal(missing.completedPoints, null);
    assert.equal(missing.percentage, null);
    assert.equal(missing.missingWeightIds.length, specifications.length);

    for (let offset = 0; offset < specifications.length; offset += 90) {
      const changes = specifications
        .slice(offset, offset + 90)
        .flatMap(({ id, points }) => [
          propose(`W-${id}`, id, points, `Synthetic exact-rounding estimate for ${id}`),
          confirm(`W-${id}`, "U-ROUNDING"),
        ]);
      assert.ok(changes.length <= 200);
      applyNext(store, changes);
    }

    const assertReady = (completedPoints, percentage) => {
      const progress = store.progress();
      assert.equal(progress.status, "ready");
      assert.equal(progress.totalPoints, 800);
      assert.equal(progress.completedPoints, completedPoints);
      assert.equal(progress.knownTotalPoints, 800);
      assert.equal(progress.knownCompletedPoints, completedPoints);
      assert.equal(progress.percentage, percentage);
      assert.equal(typeof progress.percentage, "number");
    };
    const completeStage = (stage) => {
      const changes = specifications
        .filter((specification) => specification.stage === stage)
        .map(({ id }) => ({
          op: "node.update",
          id,
          patch: {
            state: "done",
            evidence: `Synthetic verification for ${id}`,
          },
        }));
      applyNext(store, changes);
    };

    assertReady(0, 0);
    completeStage("base");
    assertReady(57, 7.13);
    completeStage("to69");
    assertReady(69, 8.63);
    completeStage("to113");
    assertReady(113, 14.13);
    completeStage("to139");
    assertReady(139, 17.38);
    completeStage("to163");
    assertReady(163, 20.38);
    completeStage("rest");
    assertReady(800, 100);
  } finally {
    store.close();
  }
});
