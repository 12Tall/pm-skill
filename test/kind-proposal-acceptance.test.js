import assert from "node:assert/strict";
import { onCleanup } from "./cleanup.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

// SYNTHETIC TEST ONLY: temporary projects, no model calls.
const cliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function project(t, nodes) {
  const root = mkdtempSync(join(tmpdir(), "pm-kind-proposal-"));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(root, { name: "Synthetic", objective: "Kind proposals" });
  const store = new ProjectStore(root);
  onCleanup(t, () => store.close());
  store.apply({
    expectedRevision: 1,
    actor: "planner",
    reason: "seed",
    changes: [
      { op: "input.add", id: "U-SEED", kind: "user", text: "seed", source: "test" },
      { op: "input.add", id: "O-OBS", kind: "observation", text: "observed", source: "test" },
      ...nodes.map((node) => ({ op: "node.add", inputId: "U-SEED", ...node })),
    ],
  });
  return { root, store };
}

const TREE = [
  { id: "APP", title: "Web app" },
  { id: "UI", title: "不要测试，只设计页面", parentId: "APP", description: "Only the layout" },
  { id: "COND", title: "如果接口变了就补测试", parentId: "APP" },
  { id: "NOTES", title: "整理笔记", parentId: "APP" },
  { id: "LOGIN", title: "设计并实现登录页", parentId: "APP", state: "in_progress", acceptance: "works" },
  { id: "DONE", title: "已完成的事", parentId: "APP", state: "done", acceptance: "a", evidence: "e" },
];

function proposalFor(request, items) {
  return {
    contract: "pm.kind-proposal",
    version: 1,
    projectId: request.projectId,
    revision: request.revision,
    rootId: request.rootId,
    digest: request.digest,
    items,
  };
}

const ITEMS = [
  { nodeId: "UI", kind: "design", reason: "The title says to design the page and not to test", questions: [] },
  { nodeId: "COND", kind: "test", reason: "Adds tests when the interface changes", questions: [] },
  { nodeId: "LOGIN", kind: null, reason: "Both design and implementation", questions: ["Split into two tasks?"] },
];

function saveUserInput(store, id, text = "yes, use these kinds") {
  const { revision } = store.info();
  store.apply({
    expectedRevision: revision,
    actor: "planner",
    reason: "save user words",
    changes: [{ op: "input.add", id, kind: "user", text, source: "chat" }],
  });
  return revision + 1;
}

function kindTableExists(root) {
  const db = new DatabaseSync(projectDatabasePath(root), { readOnly: true });
  try {
    return db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'pm_project_kinds'").get().n === 1;
  } finally {
    db.close();
  }
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code, error?.message);
    return true;
  };
}

function cli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 20000 });
}

test("prepare is read-only and lists the kind-suggest scope in tree order with parents", (t) => {
  const { root, store } = project(t, TREE);
  const request = store.kindProposalRequest();
  assert.equal(request.revision, 2);
  // Siblings follow plan-tree order, which sorts by node ID.
  assert.deepEqual(request.items.map(({ nodeId }) => nodeId), ["COND", "LOGIN", "NOTES", "UI"]);
  assert.deepEqual(
    request.items.map(({ nodeId }) => nodeId),
    store.kindSuggestions().items.map(({ nodeId }) => nodeId),
  );
  const ui = request.items.find(({ nodeId }) => nodeId === "UI");
  assert.deepEqual(ui.parents, [{ id: "APP", title: "Web app" }]);
  assert.equal(ui.description, "Only the layout");
  assert.deepEqual(ui.truncated, []);
  assert.equal(store.info().revision, 2);
  assert.equal(kindTableExists(root), false);
  assert.throws(() => store.kindProposalRequest({ rootId: "MISSING" }), expectCode("NOT_FOUND"));
  assert.deepEqual(store.kindProposalRequest({ rootId: "UI" }).items.map(({ nodeId }) => nodeId), ["UI"]);

  const viaCli = cli(["kind-prepare", "--project", root]);
  assert.equal(viaCli.status, 0, viaCli.stderr);
  assert.deepEqual(JSON.parse(viaCli.stdout), request);
});

test("prepare refuses more than 100 leaves without partial output", (t) => {
  const nodes = Array.from({ length: 101 }, (_, index) => ({ id: `N${index}`, title: `Task ${index}` }));
  const { root, store } = project(t, nodes);
  assert.throws(() => store.kindProposalRequest(), (error) => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /--root/);
    return true;
  });
  const viaCli = cli(["kind-prepare", "--project", root]);
  assert.equal(viaCli.status, 1);
  assert.equal(viaCli.stdout, "");
});

test("preview shows changes with the keyword suggestion, unresolved and unproposed leaves, and writes nothing", (t) => {
  const { root, store } = project(t, TREE);
  const request = store.kindProposalRequest();
  const preview = store.previewKindProposal(proposalFor(request, ITEMS));
  assert.deepEqual(preview.changes, [
    { nodeId: "COND", title: "如果接口变了就补测试", kind: "test", reason: ITEMS[1].reason, keyword: "test" },
    { nodeId: "UI", title: "不要测试，只设计页面", kind: "design", reason: ITEMS[0].reason, keyword: null },
  ]);
  assert.deepEqual(preview.unresolved, [
    { nodeId: "LOGIN", title: "设计并实现登录页", reason: ITEMS[2].reason, questions: ["Split into two tasks?"] },
  ]);
  assert.deepEqual(preview.notProposed, [{ nodeId: "NOTES", title: "整理笔记" }]);
  assert.equal(store.info().revision, 2);
  assert.equal(kindTableExists(root), false);
});

test("saving the user's words does not invalidate the proposal; confirm writes one revision through kind.set", (t) => {
  const { store } = project(t, TREE);
  const request = store.kindProposalRequest();
  const proposal = proposalFor(request, ITEMS);
  store.previewKindProposal(proposal);
  const revision = saveUserInput(store, "U-OK");
  const result = store.applyKindProposal({
    proposal,
    inputId: "U-OK",
    expectedRevision: revision,
    actor: "planner",
  });
  assert.deepEqual(result, {
    projectId: request.projectId,
    revision: revision + 1,
    rootId: null,
    applied: [
      { nodeId: "COND", kind: "test" },
      { nodeId: "UI", kind: "design" },
    ],
  });
  assert.deepEqual(
    store.kinds().items.map(({ nodeId, kind, inputId }) => [nodeId, kind, inputId]),
    [
      ["COND", "test", "U-OK"],
      ["UI", "design", "U-OK"],
    ],
  );
  const entries = store.history({ after: revision, limit: 5 });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].revision, revision + 1);
  assert.equal(entries[0].actor, "planner");
  assert.equal(entries[0].reason, "apply confirmed kind proposal");
  assert.deepEqual(entries[0].changes, [
    { op: "kind.set", nodeId: "COND", kind: "test", inputId: "U-OK" },
    { op: "kind.set", nodeId: "UI", kind: "design", inputId: "U-OK" },
  ]);
  assert.equal(store.tree().find(({ id }) => id === "APP").children.find(({ id }) => id === "LOGIN").state, "in_progress");
});

test("any change to a scoped leaf makes the proposal stale", (t) => {
  const cases = [
    ["field changed", (store, revision) => store.apply({ expectedRevision: revision, actor: "p", reason: "edit", changes: [
      { op: "node.update", id: "UI", patch: { description: "Now with tests" } },
    ] })],
    ["kind registered", (store, revision) => store.apply({ expectedRevision: revision, actor: "p", reason: "kind", changes: [
      { op: "kind.set", nodeId: "UI", kind: "design", inputId: "U-SEED" },
    ] })],
    ["left scope", (store, revision) => store.apply({ expectedRevision: revision, actor: "p", reason: "cancel", changes: [
      { op: "node.update", id: "NOTES", patch: { state: "cancelled" } },
    ] })],
    ["entered scope", (store, revision) => store.apply({ expectedRevision: revision, actor: "p", reason: "add", changes: [
      { op: "node.add", id: "NEW", title: "New leaf", parentId: "APP" },
    ] })],
  ];
  for (const [label, mutate] of cases) {
    const { store } = project(t, TREE);
    const proposal = proposalFor(store.kindProposalRequest(), ITEMS);
    mutate(store, store.info().revision);
    assert.throws(() => store.previewKindProposal(proposal), expectCode("STALE_REVISION"), label);
    const revision = saveUserInput(store, "U-LATE");
    assert.throws(
      () => store.applyKindProposal({ proposal, inputId: "U-LATE", expectedRevision: revision, actor: "p" }),
      expectCode("STALE_REVISION"),
      label,
    );
    assert.equal(store.info().revision, revision, label);
  }

  const { store } = project(t, TREE);
  const request = store.kindProposalRequest();
  assert.throws(
    () => store.previewKindProposal(proposalFor({ ...request, revision: request.revision + 1 }, ITEMS)),
    expectCode("STALE_REVISION"),
  );
  assert.throws(
    () => store.previewKindProposal(proposalFor({ ...request, digest: "0".repeat(64) }, ITEMS)),
    expectCode("STALE_REVISION"),
  );
});

test("binding rejects other projects, out-of-scope and duplicate nodes, and unknown fields", (t) => {
  const { store } = project(t, TREE);
  const request = store.kindProposalRequest();
  const secret = "sk-proposal-do-not-echo";
  const bad = [
    proposalFor({ ...request, projectId: "other-project" }, ITEMS),
    proposalFor(request, [{ nodeId: "DONE", kind: "write", reason: "r", questions: [] }]),
    proposalFor(request, [{ nodeId: "APP", kind: "write", reason: "r", questions: [] }]),
    proposalFor(request, [ITEMS[0], ITEMS[0]]),
    { ...proposalFor(request, ITEMS), note: secret },
    proposalFor(request, [{ nodeId: "UI", kind: null, reason: secret, questions: [] }]),
  ];
  for (const proposal of bad) {
    assert.throws(() => store.previewKindProposal(proposal), (error) => {
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  }
  assert.equal(store.info().revision, 2);
});

test("confirm checks the revision, the user input and --only before writing anything", (t) => {
  const { root, store } = project(t, TREE);
  const proposal = proposalFor(store.kindProposalRequest(), ITEMS);
  const revision = saveUserInput(store, "U-OK");
  const attempt = (options) => () =>
    store.applyKindProposal({ proposal, inputId: "U-OK", expectedRevision: revision, actor: "p", ...options });

  assert.throws(attempt({ expectedRevision: revision - 1 }), expectCode("STALE_REVISION"));
  assert.throws(attempt({ inputId: "U-MISSING" }), expectCode("NOT_FOUND"));
  assert.throws(attempt({ inputId: "O-OBS" }), expectCode("INVALID_STATE"));
  assert.throws(attempt({ nodeIds: ["LOGIN"] }), expectCode("INVALID_ARGUMENT"));
  assert.throws(attempt({ nodeIds: ["UI", "NOTES"] }), expectCode("INVALID_ARGUMENT"));
  assert.throws(attempt({ nodeIds: ["UI", "UI"] }), expectCode("INVALID_ARGUMENT"));
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(root), false);

  const only = attempt({ nodeIds: ["COND"] })();
  assert.deepEqual(only.applied, [{ nodeId: "COND", kind: "test" }]);
  assert.deepEqual(store.kinds().items.map(({ nodeId }) => nodeId), ["COND"]);
});

test("an empty write set changes nothing and creates no table", (t) => {
  const { root, store } = project(t, TREE);
  const proposal = proposalFor(store.kindProposalRequest(), [ITEMS[2]]);
  const revision = saveUserInput(store, "U-OK");
  const result = store.applyKindProposal({ proposal, inputId: "U-OK", expectedRevision: revision, actor: "p" });
  assert.deepEqual(result.applied, []);
  assert.equal(result.revision, revision);
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(root), false);
});

test("a failing write rolls back every kind and the revision", (t) => {
  const { root, store } = project(t, TREE);
  const request = store.kindProposalRequest();
  // Create the kind table through a normal kind.set on a leaf outside the proposal.
  store.apply({ expectedRevision: 2, actor: "p", reason: "kind", changes: [
    { op: "kind.set", nodeId: "NOTES", kind: "write", inputId: "U-SEED" },
  ] });
  const proposal = proposalFor(store.kindProposalRequest(), ITEMS);
  assert.notEqual(proposal.digest, request.digest);
  const revision = saveUserInput(store, "U-OK");
  // Fail the second kind insert (UI comes after COND in tree order) on a fresh store connection.
  const failing = new ProjectStore(root);
  onCleanup(t, () => failing.close());
  const before = store.kinds().items.map(({ nodeId, kind }) => [nodeId, kind]);
  const original = DatabaseSync.prototype.prepare;
  let armed = true;
  DatabaseSync.prototype.prepare = function prepare(sql, ...rest) {
    if (armed && /INSERT INTO pm_project_kinds/.test(sql)) {
      const statement = original.call(this, sql, ...rest);
      return {
        run: (...args) => {
          if (args[0] === "UI") throw Object.assign(new Error("synthetic failure"), { code: "SYNTHETIC" });
          return statement.run(...args);
        },
      };
    }
    return original.call(this, sql, ...rest);
  };
  try {
    assert.throws(
      () => failing.applyKindProposal({ proposal, inputId: "U-OK", expectedRevision: revision, actor: "p" }),
      (error) => error.code === "SYNTHETIC",
    );
  } finally {
    armed = false;
    DatabaseSync.prototype.prepare = original;
  }
  assert.equal(store.info().revision, revision);
  assert.deepEqual(store.kinds().items.map(({ nodeId, kind }) => [nodeId, kind]), before);
});

test("a concurrent change between preview and confirm makes confirm stale and writes nothing", (t) => {
  const { root, store } = project(t, TREE);
  const proposal = proposalFor(store.kindProposalRequest(), ITEMS);
  store.previewKindProposal(proposal);
  const other = new ProjectStore(root);
  onCleanup(t, () => other.close());
  other.apply({ expectedRevision: 2, actor: "other", reason: "edit", changes: [
    { op: "node.update", id: "COND", patch: { title: "补接口测试" } },
  ] });
  const revision = saveUserInput(store, "U-OK");
  assert.throws(
    () => store.applyKindProposal({ proposal, inputId: "U-OK", expectedRevision: revision, actor: "p" }),
    expectCode("STALE_REVISION"),
  );
  assert.equal(kindTableExists(root), false);
});

test("CLI preview and confirm read the proposal file and keep kind-suggest and kind-apply unchanged", (t) => {
  const { root, store } = project(t, TREE);
  const suggestBefore = cli(["kind-suggest", "--project", root]).stdout;
  const request = JSON.parse(cli(["kind-prepare", "--project", root]).stdout);
  const file = join(root, "proposal.json");
  writeFileSync(file, JSON.stringify(proposalFor(request, ITEMS)));

  const preview = cli(["kind-preview", "--project", root, "--file", file]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).changes.length, 2);
  assert.equal(cli(["kind-suggest", "--project", root]).stdout, suggestBefore);

  const revision = saveUserInput(store, "U-OK");
  const confirm = cli([
    "kind-confirm", "--project", root, "--file", file, "--input", "U-OK",
    "--expected-revision", String(revision), "--actor", "planner", "--only", "UI",
  ]);
  assert.equal(confirm.status, 0, confirm.stderr);
  assert.deepEqual(JSON.parse(confirm.stdout).applied, [{ nodeId: "UI", kind: "design" }]);

  // kind-apply still applies only unique keyword suggestions and never reads the proposal.
  const next = store.info().revision;
  const applied = cli(["kind-apply", "--project", root, "--input", "U-OK", "--expected-revision", String(next), "--actor", "planner"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout).applied, [{ nodeId: "COND", kind: "test" }]);

  writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20));
  const tooLarge = cli(["kind-preview", "--project", root, "--file", file]);
  assert.equal(tooLarge.status, 1);
  assert.equal(JSON.parse(tooLarge.stderr).error.code, "INVALID_ARGUMENT");
  writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.equal(JSON.parse(cli(["kind-preview", "--project", root, "--file", file]).stderr).error.code, "INVALID_ARGUMENT");

  const help = JSON.parse(cli(["--help"]).stdout);
  for (const command of ["kind-prepare", "kind-preview", "kind-confirm"]) {
    assert.equal(typeof help.commands[command], "string", command);
  }
});
