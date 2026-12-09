import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const APPLY_REASON = "apply unique kind suggestions";

function temporaryRoot(t, prefix = "pm-kind-apply-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function freshProject(t, prefix = "pm-kind-apply-project-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  const info = ProjectStore.initialize(project, {
    name: "Synthetic kind-apply acceptance",
    objective: "Exercise only the published T-076 public API and CLI contract",
  });
  return { root, project, info };
}

function batch(expectedRevision, changes, overrides = {}) {
  return {
    expectedRevision,
    actor: "independent-kind-apply-tester",
    reason: "prepare a synthetic T-076 acceptance fixture",
    changes,
    ...overrides,
  };
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic ${kind} input ${id}`,
    source: "synthetic T-076 acceptance fixture",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Neutral task ${id}`,
    acceptance: `Synthetic acceptance for ${id}`,
    ...overrides,
  };
}

function applyNext(store, changes, overrides = {}) {
  return store.apply(batch(store.info().revision, changes, overrides));
}

function exactKeys(value, expected, label) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), label);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function assertThrowsCode(operation, code, label = code) {
  let caught;
  assert.throws(operation, (error) => {
    caught = error;
    return true;
  }, label);
  assert.equal(caught?.code, code, `${label}: error code`);
  assert.equal(typeof caught?.message, "string", `${label}: message type`);
  assert.notEqual(caught.message.length, 0, `${label}: empty message`);
  return caught;
}

function flattenTree(nodes) {
  const result = [];
  const visit = (entry) => {
    result.push({
      id: entry.id,
      title: entry.title,
      parentId: entry.parentId,
      state: entry.state,
      acceptance: entry.acceptance,
      evidence: entry.evidence,
    });
    for (const child of entry.children) visit(child);
  };
  for (const entry of nodes) visit(entry);
  return result;
}

function publicSnapshot(store) {
  return {
    info: store.info(),
    history: store.history({ after: 0, limit: 50 }),
    kinds: store.kinds(),
    tree: flattenTree(store.tree()),
  };
}

function expectedApplyResult(suggestions) {
  const applied = [];
  const skipped = [];
  for (const item of suggestions.items) {
    if (item.suggestion === null) {
      skipped.push({ nodeId: item.nodeId, candidates: item.candidates });
    } else {
      applied.push({ nodeId: item.nodeId, kind: item.suggestion });
    }
  }
  return {
    projectId: suggestions.projectId,
    revision: suggestions.revision + (applied.length === 0 ? 0 : 1),
    rootId: suggestions.rootId,
    applied,
    skipped,
  };
}

function assertApplyShape(value, label) {
  exactKeys(
    value,
    ["projectId", "revision", "rootId", "applied", "skipped"],
    label,
  );
  assert.ok(Array.isArray(value.applied), `${label}.applied`);
  assert.ok(Array.isArray(value.skipped), `${label}.skipped`);
  value.applied.forEach((entry, index) => {
    exactKeys(entry, ["nodeId", "kind"], `${label}.applied[${index}]`);
  });
  value.skipped.forEach((entry, index) => {
    exactKeys(
      entry,
      ["nodeId", "candidates"],
      `${label}.skipped[${index}]`,
    );
    assert.ok(
      Array.isArray(entry.candidates),
      `${label}.skipped[${index}].candidates`,
    );
  });
}

function populateMixedFixture(store) {
  applyNext(store, [
    input("U-APPLY"),
    input("O-OBSERVATION", "observation"),
    node("ROOT", { title: "Main work" }),
    node("A-WRITE", {
      parentId: "ROOT",
      title: "实现 feature",
      category: "测试",
    }),
    node("B-REVIEW", {
      parentId: "ROOT",
      title: "Neutral review task",
      category: "审查",
      state: "in_progress",
    }),
    node("C-MULTI", {
      parentId: "ROOT",
      title: "修复并测试",
    }),
    node("D-NONE", {
      parentId: "ROOT",
      title: "Ordinary task",
      category: "general",
    }),
    node("E-TYPED", {
      parentId: "ROOT",
      title: "测试 already registered",
    }),
    {
      op: "kind.set",
      nodeId: "E-TYPED",
      kind: "design",
      inputId: "U-APPLY",
    },
    node("F-BLOCKED", {
      parentId: "ROOT",
      title: "设计 blocked task",
      state: "blocked",
    }),
    node("G-PARENT", {
      parentId: "ROOT",
      title: "测试 parent",
    }),
    node("G-CHILD", {
      parentId: "G-PARENT",
      title: "验收 confirm",
      state: "in_progress",
    }),
    node("H-DONE", {
      parentId: "ROOT",
      title: "总结 completed task",
      state: "done",
      evidence: "Synthetic verified evidence",
    }),
    node("Z-OUTSIDE", {
      title: "调研 outside root",
    }),
  ]);
}

function runProjectCli(args, options = {}) {
  return spawnSync(process.execPath, [projectCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty output`);
  assert.equal(line.includes("\n"), false, `${label}: expected one line`);
  assert.equal(line.includes("\r"), false, `${label}: unexpected CR`);
  return JSON.parse(line);
}

function assertCliSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.notEqual(result.status, 0, `${label}: expected failure`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload.error;
}

function startConcurrentApplyWorker(t, project, request) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const store = new ProjectStore(process.env.PM_PROJECT);
    process.send({ type: "ready" });
    process.once("message", () => {
      let message;
      try {
        message = {
          type: "result",
          result: store.applyKindSuggestions(JSON.parse(process.env.PM_REQUEST)),
        };
      } catch (error) {
        message = {
          type: "failure",
          code: typeof error?.code === "string" ? error.code : null,
          message: typeof error?.message === "string" ? error.message : "",
        };
      } finally {
        try { store.close(); } catch {}
      }
      if (process.connected) {
        process.send(message, () => process.disconnect());
      }
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_REQUEST: JSON.stringify(request),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readySettled = false;
  let outcomeSettled = false;
  let readyResolve;
  let readyReject;
  let outcomeResolve;
  let outcomeReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const outcome = new Promise((resolve, reject) => {
    outcomeResolve = resolve;
    outcomeReject = reject;
  });

  const fail = (error) => {
    if (!readySettled) {
      readySettled = true;
      readyReject(error);
    }
    if (!outcomeSettled) {
      outcomeSettled = true;
      outcomeReject(error);
    }
  };
  const timer = setTimeout(() => {
    fail(new Error(`kind-apply worker timed out: ${stderr}`));
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 15_000);
  timer.unref();

  child.on("message", (message) => {
    if (message?.type === "ready" && !readySettled) {
      readySettled = true;
      readyResolve();
    }
    if (
      (message?.type === "result" || message?.type === "failure") &&
      !outcomeSettled
    ) {
      outcomeSettled = true;
      clearTimeout(timer);
      outcomeResolve(message);
    }
  });
  child.on("error", fail);
  child.on("exit", (code, signal) => {
    if (!outcomeSettled) {
      fail(
        new Error(
          `kind-apply worker exited before reporting (${code}/${signal}): ${stderr}`,
        ),
      );
    }
  });
  ready.catch(() => {});
  outcome.catch(() => {});

  const cleanup = () => {
    clearTimeout(timer);
    if (child.connected) {
      try {
        child.disconnect();
      } catch {}
    }
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
  };
  t.after(cleanup);
  return {
    ready,
    outcome,
    go() {
      if (!child.connected) throw new Error("kind-apply worker is disconnected");
      child.send({ type: "go" });
    },
    cleanup,
  };
}

test("ProjectStore.applyKindSuggestions atomically applies only unique scoped suggestions in tree order", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-api-success-");
  const store = new ProjectStore(fixture.project);
  try {
    populateMixedFixture(store);
    assert.equal(typeof store.applyKindSuggestions, "function");

    const beforeInfo = store.info();
    const beforeTree = flattenTree(store.tree());
    const suggestions = store.kindSuggestions({ rootId: "ROOT" });
    assert.deepEqual(
      suggestions.items.map(({ nodeId, suggestion, candidates }) => ({
        nodeId,
        suggestion,
        candidates,
      })),
      [
        { nodeId: "A-WRITE", suggestion: "write", candidates: ["write"] },
        { nodeId: "B-REVIEW", suggestion: "review", candidates: ["review"] },
        {
          nodeId: "C-MULTI",
          suggestion: null,
          candidates: ["write", "test"],
        },
        { nodeId: "D-NONE", suggestion: null, candidates: [] },
        { nodeId: "G-CHILD", suggestion: "confirm", candidates: ["confirm"] },
      ],
    );

    const expected = expectedApplyResult(suggestions);
    const actual = store.applyKindSuggestions({
      rootId: "ROOT",
      inputId: "U-APPLY",
      expectedRevision: beforeInfo.revision,
      actor: "  acceptance actor  ",
    });
    assertApplyShape(actual, "API result");
    assert.deepEqual(actual, expected);
    assert.equal(actual.revision, beforeInfo.revision + 1);

    assert.deepEqual(store.kinds({ rootId: "ROOT" }).items, [
      {
        nodeId: "A-WRITE",
        title: "实现 feature",
        state: "planned",
        kind: "write",
        inputId: "U-APPLY",
      },
      {
        nodeId: "B-REVIEW",
        title: "Neutral review task",
        state: "in_progress",
        kind: "review",
        inputId: "U-APPLY",
      },
      {
        nodeId: "E-TYPED",
        title: "测试 already registered",
        state: "planned",
        kind: "design",
        inputId: "U-APPLY",
      },
      {
        nodeId: "G-CHILD",
        title: "验收 confirm",
        state: "in_progress",
        kind: "confirm",
        inputId: "U-APPLY",
      },
    ]);
    assert.deepEqual(flattenTree(store.tree()), beforeTree, "states and plan text");

    const event = store.history({ after: beforeInfo.revision, limit: 1 })[0];
    assert.equal(event.revision, beforeInfo.revision + 1);
    assert.equal(event.actor, "acceptance actor");
    assert.equal(event.reason, APPLY_REASON);
    assert.deepEqual(event.changes, [
      {
        op: "kind.set",
        nodeId: "A-WRITE",
        kind: "write",
        inputId: "U-APPLY",
      },
      {
        op: "kind.set",
        nodeId: "B-REVIEW",
        kind: "review",
        inputId: "U-APPLY",
      },
      {
        op: "kind.set",
        nodeId: "G-CHILD",
        kind: "confirm",
        inputId: "U-APPLY",
      },
    ]);
    assert.equal(
      store.kinds().items.some(({ nodeId }) => nodeId === "Z-OUTSIDE"),
      false,
      "root scope must not register an outside node",
    );
  } finally {
    store.close();
  }
});

test("no unique suggestion is a byte-identical API and CLI no-op that lists every skipped leaf", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-noop-");
  let store = new ProjectStore(fixture.project);
  let expected;
  let beforeSnapshot;
  try {
    applyNext(store, [
      input("U-NOOP"),
      node("ROOT"),
      node("A-MULTI", { parentId: "ROOT", title: "修复并测试" }),
      node("B-NONE", { parentId: "ROOT", title: "Ordinary task" }),
    ]);
    assert.equal(typeof store.applyKindSuggestions, "function");
    const suggestions = store.kindSuggestions();
    expected = expectedApplyResult(suggestions);
    assert.deepEqual(expected, {
      projectId: fixture.info.id,
      revision: 2,
      rootId: null,
      applied: [],
      skipped: [
        { nodeId: "A-MULTI", candidates: ["write", "test"] },
        { nodeId: "B-NONE", candidates: [] },
      ],
    });
    beforeSnapshot = publicSnapshot(store);
  } finally {
    store.close();
  }
  const beforeBytes = readFileSync(projectDatabasePath(fixture.project));

  store = new ProjectStore(fixture.project);
  try {
    const actual = store.applyKindSuggestions({
      inputId: "U-NOOP",
      expectedRevision: 2,
      actor: "no-op API actor",
    });
    assertApplyShape(actual, "no-op API result");
    assert.deepEqual(actual, expected);
    assert.deepEqual(publicSnapshot(store), beforeSnapshot);
  } finally {
    store.close();
  }
  assert.deepEqual(readFileSync(projectDatabasePath(fixture.project)), beforeBytes);

  const cliBytes = readFileSync(projectDatabasePath(fixture.project));
  const cli = assertCliSuccess(
    runProjectCli([
      "kind-apply",
      "--project",
      fixture.project,
      "--input",
      "U-NOOP",
      "--expected-revision",
      "2",
      "--actor",
      "no-op CLI actor",
    ]),
    "no-op kind-apply CLI",
  );
  assertApplyShape(cli, "no-op CLI result");
  assert.deepEqual(cli, expected);
  store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(publicSnapshot(store), beforeSnapshot);
  } finally {
    store.close();
  }
  assert.deepEqual(readFileSync(projectDatabasePath(fixture.project)), cliBytes);
});

test("the API requires a closed request shape, an existing user input, and an existing root without writes", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-api-input-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-VALID"),
      input("O-INVALID", "observation"),
      node("ROOT"),
      node("A", { parentId: "ROOT", title: "测试" }),
      node("B", { parentId: "ROOT", title: "审查" }),
    ]);
    assert.equal(typeof store.applyKindSuggestions, "function");
    const revision = store.info().revision;
    const before = publicSnapshot(store);
    const request = {
      rootId: "ROOT",
      inputId: "U-VALID",
      expectedRevision: revision,
      actor: "acceptance actor",
    };
    const cases = [
      [null, "INVALID_ARGUMENT", "null request"],
      [[], "INVALID_ARGUMENT", "array request"],
      [{ ...request, extra: true }, "INVALID_ARGUMENT", "unknown field"],
      [
        {
          rootId: "ROOT",
          expectedRevision: revision,
          actor: "acceptance actor",
        },
        "INVALID_ARGUMENT",
        "missing inputId",
      ],
      [{ ...request, inputId: "bad input" }, "INVALID_ARGUMENT", "bad input ID"],
      [{ ...request, inputId: "U-MISSING" }, "NOT_FOUND", "missing input"],
      [
        { ...request, inputId: "O-INVALID" },
        "INVALID_STATE",
        "observation input",
      ],
      [{ ...request, rootId: "bad root" }, "INVALID_ARGUMENT", "bad root ID"],
      [{ ...request, rootId: "MISSING" }, "NOT_FOUND", "missing root"],
    ];
    for (const [value, code, label] of cases) {
      assertThrowsCode(
        () => store.applyKindSuggestions(value),
        code,
        label,
      );
      assert.deepEqual(publicSnapshot(store), before, `${label}: state changed`);
    }
  } finally {
    store.close();
  }
});

test("invalid actors and revisions are rejected, and a concurrent edit makes the request stale without overwrite", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-api-stale-");
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("U-APPLY"),
      node("ROOT"),
      node("A", { parentId: "ROOT", title: "测试" }),
    ]);
    assert.equal(typeof store.applyKindSuggestions, "function");
    const revision = store.info().revision;
    const baseRequest = {
      inputId: "U-APPLY",
      expectedRevision: revision,
      actor: "acceptance actor",
    };
    const beforeInvalid = publicSnapshot(store);
    for (const [patch, label] of [
      [{ expectedRevision: 0 }, "zero revision"],
      [{ expectedRevision: -1 }, "negative revision"],
      [{ expectedRevision: 1.5 }, "fractional revision"],
      [{ expectedRevision: Number.MAX_SAFE_INTEGER + 1 }, "unsafe revision"],
      [{ expectedRevision: String(revision) }, "string revision"],
      [{ actor: "" }, "empty actor"],
      [{ actor: " \t " }, "blank actor"],
      [{ actor: null }, "non-string actor"],
    ]) {
      assertThrowsCode(
        () => store.applyKindSuggestions({ ...baseRequest, ...patch }),
        "INVALID_ARGUMENT",
        label,
      );
      assert.deepEqual(publicSnapshot(store), beforeInvalid, `${label}: state changed`);
    }

    const concurrent = new ProjectStore(fixture.project);
    try {
      concurrent.apply(
        batch(revision, [
          {
            op: "project.update",
            patch: { name: "Concurrent synthetic edit" },
          },
        ], {
          actor: "concurrent-writer",
          reason: "modify the project before kind-apply",
        }),
      );
    } finally {
      concurrent.close();
    }
    const afterConcurrent = publicSnapshot(store);
    assert.equal(afterConcurrent.info.revision, revision + 1);
    assertThrowsCode(
      () => store.applyKindSuggestions(baseRequest),
      "STALE_REVISION",
      "stale kind-apply request",
    );
    assert.deepEqual(publicSnapshot(store), afterConcurrent);
    assert.deepEqual(store.kinds().items, []);
  } finally {
    store.close();
  }
});

test("more than 200 unique suggestions fails atomically and advises --root scoping in API and CLI", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-limit-");
  let store = new ProjectStore(fixture.project);
  const leaves = Array.from({ length: 201 }, (_, index) =>
    node(`N-${String(index).padStart(3, "0")}`, {
      parentId: "ROOT",
      title: `测试 task ${index}`,
    }),
  );
  let before;
  try {
    store.apply(batch(1, [input("U-LIMIT"), node("ROOT"), ...leaves.slice(0, 198)]));
    store.apply(batch(2, leaves.slice(198)));
    assert.equal(typeof store.applyKindSuggestions, "function");
    assert.equal(store.kindSuggestions({ rootId: "ROOT" }).items.length, 201);
    before = publicSnapshot(store);
    const error = assertThrowsCode(
      () =>
        store.applyKindSuggestions({
          rootId: "ROOT",
          inputId: "U-LIMIT",
          expectedRevision: before.info.revision,
          actor: "limit acceptance actor",
        }),
      "INVALID_ARGUMENT",
      "API operation limit",
    );
    assert.match(error.message, /--root/u);
    assert.deepEqual(publicSnapshot(store), before);
    assert.deepEqual(store.kinds().items, []);
  } finally {
    store.close();
  }

  const beforeCliBytes = readFileSync(projectDatabasePath(fixture.project));
  const error = assertCliFailure(
    runProjectCli([
      "kind-apply",
      "--project",
      fixture.project,
      "--input",
      "U-LIMIT",
      "--expected-revision",
      String(before.info.revision),
      "--actor",
      "limit CLI actor",
      "--root",
      "ROOT",
    ]),
    "INVALID_ARGUMENT",
    "CLI operation limit",
  );
  assert.match(error.message, /--root/u);
  store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(publicSnapshot(store), before);
    assert.deepEqual(store.kinds().items, []);
  } finally {
    store.close();
  }
  assert.deepEqual(
    readFileSync(projectDatabasePath(fixture.project)),
    beforeCliBytes,
  );
});

test("a rejected source rolls back every observable write and leaves the fresh database byte-identical", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-rollback-");
  let store = new ProjectStore(fixture.project);
  let revision;
  let before;
  try {
    applyNext(store, [
      input("U-ROLLBACK"),
      input("O-ROLLBACK", "observation"),
      node("ROOT"),
      node("A", { parentId: "ROOT", title: "测试" }),
      node("B", { parentId: "ROOT", title: "审查" }),
    ]);
    assert.equal(typeof store.applyKindSuggestions, "function");
    revision = store.info().revision;
    before = publicSnapshot(store);
  } finally {
    store.close();
  }
  const beforeBytes = readFileSync(projectDatabasePath(fixture.project));

  store = new ProjectStore(fixture.project);
  try {
    assertThrowsCode(
      () =>
        store.applyKindSuggestions({
          inputId: "O-ROLLBACK",
          expectedRevision: revision,
          actor: "rollback acceptance actor",
        }),
      "INVALID_STATE",
      "observation source rollback",
    );
    assert.deepEqual(publicSnapshot(store), before);
    assert.deepEqual(store.kinds().items, []);
  } finally {
    store.close();
  }
  assert.deepEqual(readFileSync(projectDatabasePath(fixture.project)), beforeBytes);

  store = new ProjectStore(fixture.project);
  try {
    const result = store.applyKindSuggestions({
      inputId: "U-ROLLBACK",
      expectedRevision: revision,
      actor: "rollback recovery actor",
    });
    assert.deepEqual(result.applied, [
      { nodeId: "A", kind: "test" },
      { nodeId: "B", kind: "review" },
    ]);
    assert.equal(result.revision, revision + 1);
  } finally {
    store.close();
  }
});

test("two concurrent API writers serialize to exactly one commit and one STALE_REVISION", async (t) => {
  const fixture = freshProject(t, "pm-kind-apply-concurrent-");
  const setup = new ProjectStore(fixture.project);
  let suggestions;
  let revision;
  try {
    applyNext(setup, [
      input("U-CONCURRENT"),
      node("ROOT"),
      node("A", { parentId: "ROOT", title: "测试" }),
      node("B", { parentId: "ROOT", title: "审查" }),
    ]);
    assert.equal(typeof setup.applyKindSuggestions, "function");
    suggestions = setup.kindSuggestions();
    revision = setup.info().revision;
  } finally {
    setup.close();
  }

  const requests = ["concurrent actor one", "concurrent actor two"].map(
    (actor) => ({
      inputId: "U-CONCURRENT",
      expectedRevision: revision,
      actor,
    }),
  );
  const workers = requests.map((request) =>
    startConcurrentApplyWorker(t, fixture.project, request),
  );
  let outcomes;
  try {
    await Promise.all(workers.map(({ ready }) => ready));
    for (const worker of workers) worker.go();
    outcomes = await Promise.all(workers.map(({ outcome }) => outcome));
  } finally {
    for (const worker of workers) worker.cleanup();
  }

  const successes = outcomes.filter(({ type }) => type === "result");
  const failures = outcomes.filter(({ type }) => type === "failure");
  assert.equal(successes.length, 1, JSON.stringify(outcomes));
  assert.equal(failures.length, 1, JSON.stringify(outcomes));
  assert.deepEqual(successes[0].result, expectedApplyResult(suggestions));
  assert.equal(failures[0].code, "STALE_REVISION");

  const verify = new ProjectStore(fixture.project);
  try {
    assert.equal(verify.info().revision, revision + 1);
    assert.deepEqual(
      verify.kinds().items.map(({ nodeId, kind, inputId }) => ({
        nodeId,
        kind,
        inputId,
      })),
      [
        { nodeId: "A", kind: "test", inputId: "U-CONCURRENT" },
        { nodeId: "B", kind: "review", inputId: "U-CONCURRENT" },
      ],
    );
    const events = verify.history({ after: revision, limit: 2 });
    assert.equal(events.length, 1);
    assert.equal(events[0].reason, APPLY_REASON);
    assert.ok(
      requests.some(({ actor }) => actor === events[0].actor),
      "the winning actor must be audited",
    );
  } finally {
    verify.close();
  }
});

test("kind-apply CLI help and success expose the exact command, output, scope, and audit", (t) => {
  const help = assertCliSuccess(runProjectCli(["--help"]), "project CLI help");
  assert.equal(
    help.commands["kind-apply"],
    "--project ROOT --input ID --expected-revision N --actor NAME [--root ID]",
  );

  const fixture = freshProject(t, "pm-kind-apply-cli-success-");
  const setup = new ProjectStore(fixture.project);
  let expected;
  let beforeTree;
  let revision;
  try {
    populateMixedFixture(setup);
    const suggestions = setup.kindSuggestions({ rootId: "ROOT" });
    expected = expectedApplyResult(suggestions);
    beforeTree = flattenTree(setup.tree());
    revision = setup.info().revision;
  } finally {
    setup.close();
  }

  const result = runProjectCli([
    "kind-apply",
    "--project",
    fixture.project,
    "--input",
    "U-APPLY",
    "--expected-revision",
    String(revision),
    "--actor",
    "  CLI acceptance actor  ",
    "--root",
    "ROOT",
  ]);
  const actual = assertCliSuccess(result, "successful kind-apply CLI");
  assertApplyShape(actual, "successful CLI result");
  assert.deepEqual(actual, expected);
  assert.equal(result.stdout, `${JSON.stringify(expected)}\n`);

  const verify = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(flattenTree(verify.tree()), beforeTree);
    assert.deepEqual(
      verify.kinds({ rootId: "ROOT" }).items.map(({ nodeId, kind }) => ({
        nodeId,
        kind,
      })),
      [
        { nodeId: "A-WRITE", kind: "write" },
        { nodeId: "B-REVIEW", kind: "review" },
        { nodeId: "E-TYPED", kind: "design" },
        { nodeId: "G-CHILD", kind: "confirm" },
      ],
    );
    const event = verify.history({ after: revision, limit: 1 })[0];
    assert.equal(event.actor, "CLI acceptance actor");
    assert.equal(event.reason, APPLY_REASON);
    assert.equal(
      verify.kinds().items.some(({ nodeId }) => nodeId === "Z-OUTSIDE"),
      false,
    );
  } finally {
    verify.close();
  }
});

test("kind-apply CLI strictly validates all options before opening an uninitialized project", (t) => {
  const root = temporaryRoot(t, "pm-kind-apply-cli-arguments-");
  const project = join(root, "uninitialized synthetic project");
  mkdirSync(project);
  const valid = [
    "kind-apply",
    "--project",
    project,
    "--input",
    "U-INPUT",
    "--expected-revision",
    "1",
    "--actor",
    "acceptance actor",
  ];
  const invalidCases = [
    ["kind-apply"],
    ["kind-apply", "--project", project],
    [...valid.slice(0, 3), "--input"],
    [...valid.slice(0, 5), "--expected-revision"],
    [...valid.slice(0, 7), "--actor"],
    [...valid, "--root"],
    [...valid, "--unknown", "x"],
    [...valid, "extra"],
    [...valid, "--project", project],
    [...valid, "--input", "U-INPUT"],
    [...valid, "--expected-revision", "1"],
    [...valid, "--actor", "acceptance actor"],
    [...valid, "--root", "ROOT", "--root", "ROOT"],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "bad input",
      "--expected-revision",
      "1",
      "--actor",
      "acceptance actor",
    ],
    [...valid, "--root", "bad root"],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "U-INPUT",
      "--expected-revision",
      "0",
      "--actor",
      "acceptance actor",
    ],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "U-INPUT",
      "--expected-revision",
      "01",
      "--actor",
      "acceptance actor",
    ],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "U-INPUT",
      "--expected-revision",
      "1.0",
      "--actor",
      "acceptance actor",
    ],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "U-INPUT",
      "--expected-revision",
      "9007199254740992",
      "--actor",
      "acceptance actor",
    ],
    [
      "kind-apply",
      "--project",
      project,
      "--input",
      "U-INPUT",
      "--expected-revision",
      "1",
      "--actor",
      " ",
    ],
  ];
  for (const [index, args] of invalidCases.entries()) {
    assertCliFailure(
      runProjectCli(args),
      "INVALID_ARGUMENT",
      `invalid kind-apply arguments ${index}`,
    );
    assert.equal(existsSync(join(project, ".pm")), false);
  }

  assertCliFailure(
    runProjectCli(valid),
    "NOT_INITIALIZED",
    "valid kind-apply arguments on uninitialized project",
  );
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("kind-apply CLI propagates root, input-role, and stale errors without partial writes", (t) => {
  const fixture = freshProject(t, "pm-kind-apply-cli-errors-");
  let store = new ProjectStore(fixture.project);
  let revision;
  let before;
  try {
    applyNext(store, [
      input("U-VALID"),
      input("O-INVALID", "observation"),
      node("ROOT"),
      node("A", { parentId: "ROOT", title: "测试" }),
      node("B", { parentId: "ROOT", title: "审查" }),
    ]);
    revision = store.info().revision;
    before = publicSnapshot(store);
  } finally {
    store.close();
  }

  const base = [
    "kind-apply",
    "--project",
    fixture.project,
    "--expected-revision",
    String(revision),
    "--actor",
    "CLI error actor",
  ];
  for (const [extra, code, label] of [
    [["--input", "U-MISSING"], "NOT_FOUND", "missing input"],
    [["--input", "O-INVALID"], "INVALID_STATE", "observation input"],
    [
      ["--input", "U-VALID", "--root", "MISSING"],
      "NOT_FOUND",
      "missing root",
    ],
  ]) {
    assertCliFailure(runProjectCli([...base, ...extra]), code, label);
    store = new ProjectStore(fixture.project);
    try {
      assert.deepEqual(publicSnapshot(store), before, `${label}: state changed`);
    } finally {
      store.close();
    }
  }

  const writer = new ProjectStore(fixture.project);
  try {
    writer.apply(
      batch(revision, [
        {
          op: "project.update",
          patch: { objective: "Concurrent CLI stale fixture" },
        },
      ], {
        actor: "concurrent-cli-writer",
        reason: "create a stale kind-apply CLI request",
      }),
    );
    before = publicSnapshot(writer);
  } finally {
    writer.close();
  }
  assertCliFailure(
    runProjectCli([...base, "--input", "U-VALID"]),
    "STALE_REVISION",
    "stale CLI request",
  );
  store = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(publicSnapshot(store), before);
    assert.deepEqual(store.kinds().items, []);
  } finally {
    store.close();
  }
});
