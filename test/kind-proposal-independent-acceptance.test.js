// Independent acceptance tests for T-085 (archived contract: plan document docs:tasks:085-kind-proposal.md),
import { onCleanup } from "./cleanup.js";
// written only from the contract and the public CLI / ProjectStore API.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const CONFIRM_REASON = "apply confirmed kind proposal";
const SECRET = "ZZ-PROPOSAL-TEXT-MARKER-ZZ";

const KIND_MEANINGS = [
  ["understand", "Clarify requirements, collect facts, ask questions"],
  ["design", "Decide structure, interfaces or user experience"],
  ["plan", "Break down work, order it, estimate it"],
  ["write", "Implement or change code, docs or other files"],
  ["test", "Write or run tests, independent acceptance"],
  ["review", "Read-only review of changes"],
  ["conclude", "Summarize results, write a report"],
  ["confirm", "Final confirmation that the delivery meets the requirement"],
];

// ---------- helpers ----------

function freshProject(t, prefix = "pm-kind-proposal-indep-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onCleanup(t, () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic kind proposal independent acceptance",
    objective: "Exercise only the published T-085 contract",
  });
  const store = new ProjectStore(project);
  onCleanup(t, () => {
    try { store.close(); } catch {}
  });
  return { root, project, store, dbPath: projectDatabasePath(project) };
}

function applyNext(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "independent-kind-proposal-tester",
    reason: "prepare synthetic T-085 fixture",
    changes,
  });
}

function input(id, kind = "user") {
  return {
    op: "input.add",
    id,
    kind,
    text: `Synthetic ${kind} input ${id}`,
    source: "synthetic T-085 fixture",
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

function kindTableExists(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pm_project_kinds'")
        .all().length > 0
    );
  } finally {
    db.close();
  }
}

function compareCodePoints(a, b) {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

function expectedDigest(request) {
  return createHash("sha256")
    .update(canonical({ projectId: request.projectId, rootId: request.rootId, items: request.items }), "utf8")
    .digest("hex");
}

function proposalFrom(request, items, overrides = {}) {
  return {
    contract: "pm.kind-proposal",
    version: 1,
    projectId: request.projectId,
    revision: request.revision,
    rootId: request.rootId,
    digest: request.digest,
    items,
    ...overrides,
  };
}

function item(nodeId, kind, extra = {}) {
  return {
    nodeId,
    kind,
    reason: `synthetic reason for ${nodeId}`,
    questions: kind === null ? [`Which kind is ${nodeId}?`] : [],
    ...extra,
  };
}

function assertThrowsCode(fn, code, label) {
  let caught;
  assert.throws(fn, (error) => {
    caught = error;
    return true;
  }, label);
  assert.equal(caught?.code, code, `${label}: code (message: ${caught?.message})`);
  assert.equal(typeof caught.message, "string");
  assert.notEqual(caught.message.length, 0);
  return caught;
}

function runCli(args) {
  return spawnSync(process.execPath, [projectCli, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function oneJsonLine(text, label) {
  assert.equal(text.endsWith("\n"), true, `${label}: final newline`);
  const line = text.slice(0, -1);
  assert.equal(line.includes("\n"), false, `${label}: one line`);
  return JSON.parse(line);
}

function cliOk(args, label) {
  const result = runCli(args);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return oneJsonLine(result.stdout, label);
}

function cliFail(args, code, label) {
  const result = runCli(args);
  assert.equal(result.status, 1, `${label}: exit code (stdout ${result.stdout})`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = oneJsonLine(result.stderr, label);
  assert.deepEqual(Object.keys(payload), ["error"], label);
  assert.deepEqual(Object.keys(payload.error).sort(), ["code", "message"], label);
  assert.equal(payload.error.code, code, `${label}: ${payload.error.message}`);
  return payload.error;
}

function writeJson(dir, name, value) {
  const file = join(dir, name);
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

// Fixture: ROOT > P1 > P2 > P3 > DEEP, plus varied leaves, typed leaf, blocked/done leaves, outside root.
function populateFixture(store) {
  applyNext(store, [
    input("U-REAL"),
    input("O-OBS", "observation"),
    node("ROOT", { title: "Root work" }),
    node("P1", { parentId: "ROOT", title: "Parent one" }),
    node("P2", { parentId: "P1", title: "Parent two" }),
    node("P3", { parentId: "P2", title: "Parent three" }),
    node("P4-DEEP", { parentId: "P3", title: "Deep leaf", description: "deep description" }),
    node("A-NEG", { parentId: "ROOT", title: "不要测试，只设计页面", category: "ui" }),
    node("B-COND", { parentId: "ROOT", title: "如果接口变了就更新文档" }),
    node("C-ZERO", { parentId: "ROOT", title: "Ordinary chore" }),
    node("D-MULTI", { parentId: "ROOT", title: "修复并测试", state: "in_progress" }),
    node("E-NOTPROPOSED", { parentId: "ROOT", title: "Some untouched leaf" }),
    node("F-TYPED", { parentId: "ROOT", title: "Typed leaf" }),
    { op: "kind.set", nodeId: "F-TYPED", kind: "write", inputId: "U-REAL" },
    node("G-BLOCKED", { parentId: "ROOT", title: "Blocked leaf", state: "blocked" }),
    node("H-DONE", { parentId: "ROOT", title: "Done leaf", state: "done", evidence: "synthetic evidence" }),
    node("Z-OUTSIDE", { title: "Outside root leaf" }),
  ]);
}

// Fixture without any kind.set (so the kind table should not exist).
function populateUntyped(store) {
  applyNext(store, [
    input("U-REAL"),
    input("O-OBS", "observation"),
    node("ROOT", { title: "Root work" }),
    node("A-NEG", { parentId: "ROOT", title: "不要测试，只设计页面" }),
    node("B-COND", { parentId: "ROOT", title: "如果接口变了就更新文档" }),
    node("C-ZERO", { parentId: "ROOT", title: "Ordinary chore" }),
    node("D-MULTI", { parentId: "ROOT", title: "修复并测试" }),
    node("E-NOTPROPOSED", { parentId: "ROOT", title: "Some untouched leaf" }),
    node("Z-OUTSIDE", { title: "Outside root leaf" }),
  ]);
}

// ---------- 1. kind-prepare ----------

test("kind-prepare: closed key order, kinds table, scope equals kind-suggest, parents, digest", (t) => {
  const { store, project } = freshProject(t);
  populateFixture(store);
  const before = store.info();
  const historyBefore = store.history({ after: 0, limit: 50 });

  for (const rootId of [undefined, "ROOT", "P2"]) {
    const request = store.kindProposalRequest(rootId === undefined ? {} : { rootId });
    assert.deepEqual(Object.keys(request), [
      "contract", "version", "projectId", "revision", "rootId", "digest", "kinds", "instructions", "items",
    ]);
    assert.equal(request.contract, "pm.kind-proposal-request");
    assert.equal(request.version, 1);
    assert.equal(request.projectId, before.id);
    assert.equal(request.revision, before.revision);
    assert.equal(request.rootId, rootId ?? null);
    assert.deepEqual(request.kinds, KIND_MEANINGS.map(([kind, meaning]) => ({ kind, meaning })));
    for (const k of request.kinds) assert.deepEqual(Object.keys(k), ["kind", "meaning"]);
    assert.equal(typeof request.instructions, "string");
    assert.match(request.instructions, /pm\.kind-proposal/u);
    assert.match(request.instructions, /null/u);
    assert.match(request.digest, /^[0-9a-f]{64}$/u);
    assert.equal(request.digest, expectedDigest(request), "digest = sha256(canonical {projectId,rootId,items})");

    const suggestions = store.kindSuggestions(rootId === undefined ? {} : { rootId });
    assert.deepEqual(
      request.items.map((i) => [i.nodeId, i.title, i.state]),
      suggestions.items.map((i) => [i.nodeId, i.title, i.state]),
      `scope equals kind-suggest for root ${rootId}`,
    );
    for (const entry of request.items) {
      assert.deepEqual(Object.keys(entry), [
        "nodeId", "title", "state", "category", "description", "acceptance", "truncated", "parents",
      ]);
      assert.deepEqual(entry.truncated, []);
      for (const p of entry.parents) assert.deepEqual(Object.keys(p), ["id", "title"]);
    }
  }

  const global = store.kindProposalRequest({});
  const ids = global.items.map((i) => i.nodeId);
  assert.ok(!ids.includes("F-TYPED") && !ids.includes("G-BLOCKED") && !ids.includes("H-DONE") && !ids.includes("ROOT"));
  assert.ok(ids.includes("Z-OUTSIDE"));
  const deep = global.items.find((i) => i.nodeId === "P4-DEEP");
  assert.deepEqual(deep.parents, [
    { id: "P3", title: "Parent three" },
    { id: "P2", title: "Parent two" },
    { id: "P1", title: "Parent one" },
  ]);
  assert.equal(deep.description, "deep description");
  assert.equal(deep.acceptance, "Synthetic acceptance for P4-DEEP");
  const neg = global.items.find((i) => i.nodeId === "A-NEG");
  assert.equal(neg.category, "ui");
  assert.deepEqual(neg.parents, [{ id: "ROOT", title: "Root work" }]);
  assert.deepEqual(global.items.find((i) => i.nodeId === "Z-OUTSIDE").parents, []);
  assert.equal(global.items.find((i) => i.nodeId === "D-MULTI").state, "in_progress");

  // Different rootId gives different digest.
  assert.notEqual(store.kindProposalRequest({ rootId: "ROOT" }).digest, global.digest);

  assertThrowsCode(() => store.kindProposalRequest({ rootId: "MISSING" }), "NOT_FOUND", "missing root");
  assert.deepEqual(store.info(), before);
  assert.deepEqual(store.history({ after: 0, limit: 50 }), historyBefore);

  // CLI equals API.
  assert.deepEqual(cliOk(["kind-prepare", "--project", project], "prepare cli"), global);
  assert.deepEqual(
    cliOk(["kind-prepare", "--project", project, "--root", "ROOT"], "prepare cli root"),
    store.kindProposalRequest({ rootId: "ROOT" }),
  );
  cliFail(["kind-prepare", "--project", project, "--root", "MISSING"], "NOT_FOUND", "prepare missing root");
  assert.equal(store.info().revision, before.revision);
});

test("kind-prepare: 2000-code-point truncation with astral characters and truncated list", (t) => {
  const { store } = freshProject(t);
  const astral = "😀";
  applyNext(store, [
    node("L1", { description: astral.repeat(2001), acceptance: astral.repeat(2000) }),
    node("L2", { description: "short", acceptance: `${"a".repeat(1999)}${astral}${astral}` }),
    node("L3", { description: astral.repeat(2500), acceptance: "x".repeat(2001), title: astral.repeat(10) }),
  ]);
  const request = store.kindProposalRequest({});
  const [l1, l2, l3] = request.items;
  assert.equal([...l1.description].length, 2000);
  assert.equal(l1.description, astral.repeat(2000));
  assert.deepEqual(l1.truncated, ["description"]);
  assert.equal(l1.acceptance, astral.repeat(2000));
  assert.equal(l2.acceptance, `${"a".repeat(1999)}${astral}`);
  assert.deepEqual(l2.truncated, ["acceptance"]);
  assert.equal(l2.description, "short");
  assert.deepEqual([...l3.truncated].sort(), ["acceptance", "description"]);
  assert.equal(l3.description, astral.repeat(2000));
  assert.equal(l3.acceptance, "x".repeat(2000));
  assert.equal(l3.title, astral.repeat(10));
  assert.equal(request.digest, expectedDigest(request));
});

test("kind-prepare: more than 100 leaves is rejected with --root hint and no partial output", (t) => {
  const { store, project } = freshProject(t);
  applyNext(store, [node("GROUP-A", { title: "Group A" })]);
  const changes = [];
  for (let i = 0; i < 100; i += 1) changes.push(node(`A-${String(i).padStart(3, "0")}`, { parentId: "GROUP-A" }));
  applyNext(store, changes.slice(0, 50));
  applyNext(store, changes.slice(50));
  // exactly 100 leaves -> fine
  assert.equal(store.kindProposalRequest({}).items.length, 100);
  applyNext(store, [node("GROUP-B", { title: "Group B" }), node("B-000", { parentId: "GROUP-B" })]);
  const revision = store.info().revision;
  const error = assertThrowsCode(() => store.kindProposalRequest({}), "INVALID_ARGUMENT", "101 leaves");
  assert.match(error.message, /--root/u);
  const cliError = cliFail(["kind-prepare", "--project", project], "INVALID_ARGUMENT", "101 leaves cli");
  assert.match(cliError.message, /--root/u);
  assert.equal(store.kindProposalRequest({ rootId: "GROUP-A" }).items.length, 100);
  assert.equal(store.kindProposalRequest({ rootId: "GROUP-B" }).items.length, 1);
  assert.equal(store.info().revision, revision);
});

// ---------- 2/4. kind-preview ----------

test("kind-preview: changes/unresolved/notProposed in tree order, keyword from kind-suggest, writes nothing", (t) => {
  const { store, project, root, dbPath } = freshProject(t);
  populateUntyped(store);
  const before = store.info();
  const history = store.history({ after: 0, limit: 50 });
  const request = store.kindProposalRequest({ rootId: "ROOT" });
  const suggestions = store.kindSuggestions({ rootId: "ROOT" });
  const keyword = (id) => suggestions.items.find((i) => i.nodeId === id).suggestion;

  // items given in reverse tree order to check ordering
  const proposal = proposalFrom(request, [
    item("D-MULTI", null, { questions: ["Fix first or test first?", "Both?"] }),
    item("C-ZERO", "plan"),
    item("B-COND", "write"),
    item("A-NEG", "design", { reason: "negation: only design the page" }),
  ]);
  const bytes = readFileSync(dbPath);
  const preview = store.previewKindProposal(proposal);
  assert.deepEqual(Object.keys(preview), ["projectId", "revision", "rootId", "digest", "changes", "unresolved", "notProposed"]);
  assert.equal(preview.projectId, before.id);
  assert.equal(preview.rootId, "ROOT");
  assert.equal(preview.digest, request.digest);
  assert.deepEqual(preview.changes, [
    { nodeId: "A-NEG", title: "不要测试，只设计页面", kind: "design", reason: "negation: only design the page", keyword: keyword("A-NEG") },
    { nodeId: "B-COND", title: "如果接口变了就更新文档", kind: "write", reason: "synthetic reason for B-COND", keyword: keyword("B-COND") },
    { nodeId: "C-ZERO", title: "Ordinary chore", kind: "plan", reason: "synthetic reason for C-ZERO", keyword: keyword("C-ZERO") },
  ]);
  for (const c of preview.changes) assert.deepEqual(Object.keys(c), ["nodeId", "title", "kind", "reason", "keyword"]);
  assert.notEqual(preview.changes[0].keyword, "design", "keyword shows the difference for the negation example");
  assert.equal(preview.changes[2].keyword, null, "zero-candidate leaf has keyword null");
  assert.deepEqual(preview.unresolved, [
    { nodeId: "D-MULTI", title: "修复并测试", reason: "synthetic reason for D-MULTI", questions: ["Fix first or test first?", "Both?"] },
  ]);
  assert.deepEqual(Object.keys(preview.unresolved[0]), ["nodeId", "title", "reason", "questions"]);
  assert.deepEqual(preview.notProposed, [{ nodeId: "E-NOTPROPOSED", title: "Some untouched leaf" }]);

  assert.deepEqual(store.info(), before);
  assert.deepEqual(store.history({ after: 0, limit: 50 }), history);
  assert.equal(kindTableExists(project), false);
  assert.deepEqual(readFileSync(dbPath), bytes);

  const file = writeJson(root, "proposal.json", proposal);
  assert.deepEqual(cliOk(["kind-preview", "--project", project, "--file", file], "preview cli"), preview);
  assert.equal(store.info().revision, before.revision);
  assert.equal(kindTableExists(project), false);

  // empty item list is allowed: everything notProposed
  const empty = store.previewKindProposal(proposalFrom(request, []));
  assert.deepEqual(empty.changes, []);
  assert.deepEqual(empty.unresolved, []);
  assert.deepEqual(empty.notProposed.map((i) => i.nodeId), request.items.map((i) => i.nodeId));
});

test("proposal structure errors are INVALID_ARGUMENT and never echo proposal text; nothing written", (t) => {
  const { store, project, root } = freshProject(t);
  populateUntyped(store);
  const request = store.kindProposalRequest({ rootId: "ROOT" });
  const good = () => proposalFrom(request, [item("A-NEG", "design", { reason: `ok ${SECRET}` })]);
  // sanity: good proposal is accepted
  store.previewKindProposal(good());
  const revision = store.info().revision;

  const secretItem = (extra) => ({ ...item("A-NEG", "design"), reason: `${SECRET} reason`, ...extra });
  const cases = [
    ["kind null without questions", proposalFrom(request, [{ nodeId: "A-NEG", kind: null, reason: `${SECRET}`, questions: [] }])],
    ["unknown top-level field", { ...good(), extra: SECRET }],
    ["missing top-level field", (() => { const p = good(); delete p.digest; return p; })()],
    ["wrong contract", { ...good(), contract: "pm.kind-proposal-request" }],
    ["wrong version", { ...good(), version: 2 }],
    ["unknown item field", proposalFrom(request, [secretItem({ note: SECRET })])],
    ["missing item field", proposalFrom(request, [{ nodeId: "A-NEG", kind: "design", reason: SECRET }])],
    ["invalid kind", proposalFrom(request, [secretItem({ kind: "deploy" })])],
    ["duplicate nodeId", proposalFrom(request, [secretItem(), secretItem({ kind: "plan" })])],
    ["out of scope nodeId", proposalFrom(request, [{ ...secretItem(), nodeId: "Z-OUTSIDE" }])],
    ["unknown nodeId", proposalFrom(request, [{ ...secretItem(), nodeId: "NO-SUCH" }])],
    ["parent nodeId not a scoped leaf", proposalFrom(request, [{ ...secretItem(), nodeId: "ROOT" }])],
    ["empty reason", proposalFrom(request, [{ nodeId: "A-NEG", kind: "design", reason: "", questions: [SECRET] }])],
    ["reason 501 code points", proposalFrom(request, [secretItem({ reason: `${SECRET}${"😀".repeat(501 - SECRET.length)}` })])],
    ["6 questions", proposalFrom(request, [secretItem({ kind: null, questions: Array(6).fill(`${SECRET}?`) })])],
    ["empty question", proposalFrom(request, [secretItem({ kind: null, questions: [""] })])],
    ["question 301 code points", proposalFrom(request, [secretItem({ kind: null, questions: [`${SECRET}${"😀".repeat(301 - SECRET.length)}`] })])],
    ["items not array", { ...good(), items: SECRET }],
    ["101 items", proposalFrom(request, Array.from({ length: 101 }, () => secretItem()))],
    ["wrong projectId", { ...good(), projectId: "00000000-0000-0000-0000-000000000000" }],
  ];
  for (const [label, proposal] of cases) {
    const error = assertThrowsCode(() => store.previewKindProposal(proposal), "INVALID_ARGUMENT", label);
    assert.equal(error.message.includes(SECRET), false, `${label}: message echoes proposal text: ${error.message}`);
    const error2 = assertThrowsCode(
      () => store.applyKindProposal({ proposal, inputId: "U-REAL", expectedRevision: revision, actor: "tester" }),
      "INVALID_ARGUMENT",
      `${label} (confirm)`,
    );
    assert.equal(error2.message.includes(SECRET), false, `${label}: confirm message echoes text`);
  }
  // field path in message for one case
  const pathError = assertThrowsCode(
    () => store.previewKindProposal(proposalFrom(request, [{ nodeId: "A-NEG", kind: null, reason: "r", questions: [] }])),
    "INVALID_ARGUMENT",
    "path",
  );
  assert.match(pathError.message, /items/u);

  // boundaries accepted: reason 500 astral code points, 5 questions of 300 astral code points
  store.previewKindProposal(proposalFrom(request, [
    item("A-NEG", null, { reason: "😀".repeat(500), questions: Array(5).fill("😀".repeat(300)) }),
  ]));

  // CLI: same rejection, no echo
  const file = writeJson(root, "bad.json", cases[0][1]);
  const cliError = cliFail(["kind-preview", "--project", project, "--file", file], "INVALID_ARGUMENT", "cli null w/o questions");
  assert.equal(cliError.message.includes(SECRET), false);
  const notJson = writeJson(root, "notjson.json", `{"contract": "${SECRET}"`);
  const notJsonError = cliFail(["kind-preview", "--project", project, "--file", notJson], "INVALID_ARGUMENT", "cli bad json");
  assert.equal(notJsonError.message.includes(SECRET), false);

  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
});

test("CLI rejects proposal files over 1 MiB for preview and confirm", (t) => {
  const { store, project, root } = freshProject(t);
  populateUntyped(store);
  const request = store.kindProposalRequest({});
  const proposal = proposalFrom(request, [item("A-NEG", "design")]);
  const text = JSON.stringify(proposal);
  const padded = `${text}${" ".repeat(1024 * 1024 + 1 - Buffer.byteLength(text))}`;
  assert.ok(Buffer.byteLength(padded) > 1024 * 1024);
  const big = writeJson(root, "big.json", padded);
  const exact = writeJson(root, "exact.json", `${text}${" ".repeat(1024 * 1024 - Buffer.byteLength(text))}`);
  // exactly 1 MiB is still fine
  cliOk(["kind-preview", "--project", project, "--file", exact], "1 MiB preview");
  cliFail(["kind-preview", "--project", project, "--file", big], "INVALID_ARGUMENT", "big preview");
  const revision = store.info().revision;
  cliFail([
    "kind-confirm", "--project", project, "--file", big, "--input", "U-REAL",
    "--expected-revision", String(revision), "--actor", "tester",
  ], "INVALID_ARGUMENT", "big confirm");
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
});

// ---------- 3. binding / staleness ----------

const STALE_MUTATIONS = [
  ["title change", [{ op: "node.update", id: "A-NEG", patch: { title: "changed title" } }]],
  ["description change", [{ op: "node.update", id: "B-COND", patch: { description: "new description" } }]],
  ["acceptance change", [{ op: "node.update", id: "C-ZERO", patch: { acceptance: "new acceptance" } }]],
  ["category change", [{ op: "node.update", id: "C-ZERO", patch: { category: "other" } }]],
  ["state change within scope", [{ op: "node.update", id: "C-ZERO", patch: { state: "in_progress" } }]],
  ["kind registered", [{ op: "kind.set", nodeId: "E-NOTPROPOSED", kind: "plan", inputId: "U-REAL" }]],
  ["leaf leaves scope (blocked)", [{ op: "node.update", id: "E-NOTPROPOSED", patch: { state: "blocked" } }]],
  ["leaf leaves scope (gets a child)", [node("C-ZERO-CHILD", { parentId: "C-ZERO" })]],
  ["new leaf enters scope", [node("Y-NEW", { parentId: "ROOT" })]],
];

for (const [label, mutation] of STALE_MUTATIONS) {
  test(`stale: ${label} -> STALE_REVISION for preview and confirm, nothing written`, (t) => {
    const { store, project, root } = freshProject(t);
    populateUntyped(store);
    const request = store.kindProposalRequest({ rootId: "ROOT" });
    const proposal = proposalFrom(request, [item("A-NEG", "design"), item("B-COND", "write")]);
    applyNext(store, mutation);
    const info = store.info();
    const kinds = store.kinds();
    assertThrowsCode(() => store.previewKindProposal(proposal), "STALE_REVISION", `${label} preview`);
    assertThrowsCode(
      () => store.applyKindProposal({ proposal, inputId: "U-REAL", expectedRevision: info.revision, actor: "tester" }),
      "STALE_REVISION",
      `${label} confirm`,
    );
    const file = writeJson(root, "p.json", proposal);
    cliFail(["kind-preview", "--project", project, "--file", file], "STALE_REVISION", `${label} cli preview`);
    cliFail([
      "kind-confirm", "--project", project, "--file", file, "--input", "U-REAL",
      "--expected-revision", String(info.revision), "--actor", "tester",
    ], "STALE_REVISION", `${label} cli confirm`);
    assert.deepEqual(store.info(), info);
    assert.deepEqual(store.kinds(), kinds);
  });
}

test("stale: proposal revision greater than current, and wrong digest", (t) => {
  const { store, project } = freshProject(t);
  populateUntyped(store);
  const request = store.kindProposalRequest({ rootId: "ROOT" });
  const revision = store.info().revision;
  const ahead = proposalFrom(request, [item("A-NEG", "design")], { revision: revision + 1 });
  assertThrowsCode(() => store.previewKindProposal(ahead), "STALE_REVISION", "revision ahead");
  const flipped = request.digest.replace(/^./u, (c) => (c === "0" ? "1" : "0"));
  const wrongDigest = proposalFrom(request, [item("A-NEG", "design")], { digest: flipped });
  assertThrowsCode(() => store.previewKindProposal(wrongDigest), "STALE_REVISION", "wrong digest");
  // digest for another root does not bind
  const other = proposalFrom(request, [item("A-NEG", "design")], { digest: store.kindProposalRequest({}).digest });
  assertThrowsCode(() => store.previewKindProposal(other), "STALE_REVISION", "digest of another scope");
  for (const p of [ahead, wrongDigest]) {
    assertThrowsCode(
      () => store.applyKindProposal({ proposal: p, inputId: "U-REAL", expectedRevision: revision, actor: "tester" }),
      "STALE_REVISION",
      "confirm stale",
    );
  }
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
});

// ---------- 5. kind-confirm ----------

test("confirm succeeds after input.add and unrelated changes; one revision, one history entry, tree order", (t) => {
  const { store, project } = freshProject(t);
  populateUntyped(store);
  const request = store.kindProposalRequest({ rootId: "ROOT" });
  const proposal = proposalFrom(request, [
    item("D-MULTI", null),
    item("C-ZERO", "plan"),
    item("A-NEG", "design"),
  ]);
  store.previewKindProposal(proposal);
  applyNext(store, [input("U-ANSWER")]);
  applyNext(store, [{ op: "node.update", id: "Z-OUTSIDE", patch: { title: "outside changed" } }]);
  // preview is still valid
  store.previewKindProposal(proposal);
  const before = store.info();
  const treeBefore = JSON.stringify(store.tree());
  assertThrowsCode(
    () => store.applyKindProposal({ proposal, inputId: "U-ANSWER", expectedRevision: before.revision - 1, actor: "tester" }),
    "STALE_REVISION",
    "expected revision mismatch",
  );
  assert.equal(store.info().revision, before.revision);

  const result = store.applyKindProposal({ proposal, inputId: "U-ANSWER", expectedRevision: before.revision, actor: "kind-tester" });
  assert.deepEqual(result, {
    projectId: before.id,
    revision: before.revision + 1,
    rootId: "ROOT",
    applied: [{ nodeId: "A-NEG", kind: "design" }, { nodeId: "C-ZERO", kind: "plan" }],
  });
  assert.deepEqual(Object.keys(result), ["projectId", "revision", "rootId", "applied"]);
  assert.equal(store.info().revision, before.revision + 1);
  const events = store.history({ after: before.revision, limit: 10 });
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CONFIRM_REASON);
  assert.equal(events[0].actor, "kind-tester");
  assert.equal(events[0].revision, before.revision + 1);
  const kinds = store.kinds().items;
  const byNode = Object.fromEntries(kinds.map((k) => [k.nodeId, k]));
  assert.equal(byNode["A-NEG"].kind, "design");
  assert.equal(byNode["C-ZERO"].kind, "plan");
  assert.equal(byNode["D-MULTI"], undefined, "unresolved is never written");
  assert.equal(byNode["E-NOTPROPOSED"], undefined);
  assert.equal(JSON.stringify(store.tree()).replaceAll("outside changed", ""), treeBefore.replaceAll("outside changed", ""), "node states unchanged");
  assert.equal(kindTableExists(project), true);

  // re-confirm now stale (leaves registered -> left scope)
  assertThrowsCode(
    () => store.applyKindProposal({ proposal, inputId: "U-ANSWER", expectedRevision: store.info().revision, actor: "tester" }),
    "STALE_REVISION",
    "reconfirm",
  );
});

test("confirm via CLI with --only, --only outside changes rejected, empty write set writes nothing", (t) => {
  const { store, project, root } = freshProject(t);
  populateUntyped(store);
  const request = store.kindProposalRequest({});
  const proposal = proposalFrom(request, [
    item("A-NEG", "design"),
    item("B-COND", "write"),
    item("C-ZERO", "plan"),
    item("D-MULTI", null),
  ]);
  const file = writeJson(root, "p.json", proposal);
  const rev = () => String(store.info().revision);
  const base = (extra) => [
    "kind-confirm", "--project", project, "--file", file, "--input", "U-REAL",
    "--expected-revision", rev(), "--actor", "cli-tester", ...extra,
  ];

  const revision = store.info().revision;
  cliFail(base(["--only", "A-NEG,D-MULTI"]), "INVALID_ARGUMENT", "--only unresolved");
  cliFail(base(["--only", "E-NOTPROPOSED"]), "INVALID_ARGUMENT", "--only not proposed");
  cliFail(base(["--only", "Z-OUTSIDE"]), "INVALID_ARGUMENT", "--only not in proposal");
  cliFail(base(["--only", "NOPE"]), "INVALID_ARGUMENT", "--only unknown");
  assertThrowsCode(
    () => store.applyKindProposal({ proposal, inputId: "U-REAL", expectedRevision: revision, actor: "t", nodeIds: ["A-NEG", "D-MULTI"] }),
    "INVALID_ARGUMENT",
    "api nodeIds outside changes",
  );
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);

  // non-user and missing input: same codes as kind.set, nothing written
  cliFail([
    "kind-confirm", "--project", project, "--file", file, "--input", "O-OBS",
    "--expected-revision", rev(), "--actor", "cli-tester",
  ], "INVALID_STATE", "observation input");
  cliFail([
    "kind-confirm", "--project", project, "--file", file, "--input", "U-MISSING",
    "--expected-revision", rev(), "--actor", "cli-tester",
  ], "NOT_FOUND", "missing input");
  assertThrowsCode(
    () => store.applyKindProposal({ proposal, inputId: "O-OBS", expectedRevision: revision, actor: "t" }),
    "INVALID_STATE",
    "api observation input",
  );
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);

  // empty write set: only unresolved items
  const onlyNull = writeJson(root, "null.json", proposalFrom(request, [item("D-MULTI", null)]));
  const emptyResult = cliOk([
    "kind-confirm", "--project", project, "--file", onlyNull, "--input", "U-REAL",
    "--expected-revision", rev(), "--actor", "cli-tester",
  ], "empty write set");
  assert.deepEqual(emptyResult, { projectId: request.projectId, revision, rootId: null, applied: [] });
  const emptyApi = store.applyKindProposal({ proposal: proposalFrom(request, []), inputId: "U-REAL", expectedRevision: revision, actor: "t" });
  assert.deepEqual(emptyApi, { projectId: request.projectId, revision, rootId: null, applied: [] });
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
  assert.equal(store.history({ after: revision, limit: 5 }).length, 0);

  // --only subset (given out of tree order)
  const out = cliOk(base(["--only", "C-ZERO,A-NEG"]), "--only subset");
  assert.deepEqual(out, {
    projectId: request.projectId,
    revision: revision + 1,
    rootId: null,
    applied: [{ nodeId: "A-NEG", kind: "design" }, { nodeId: "C-ZERO", kind: "plan" }],
  });
  const kinds = Object.fromEntries(store.kinds().items.map((k) => [k.nodeId, k.kind]));
  assert.deepEqual(kinds, { "A-NEG": "design", "C-ZERO": "plan" });
  const events = store.history({ after: revision, limit: 5 });
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, CONFIRM_REASON);
  assert.equal(events[0].actor, "cli-tester");
});

// ---------- regressions ----------

test("kind-suggest and kind-apply are unchanged and kind-apply never adopts a proposal", (t) => {
  const { store, project, root } = freshProject(t);
  populateUntyped(store);
  const suggestBefore = cliOk(["kind-suggest", "--project", project, "--root", "ROOT"], "suggest before");
  assert.deepEqual(suggestBefore, store.kindSuggestions({ rootId: "ROOT" }));
  const request = store.kindProposalRequest({ rootId: "ROOT" });
  const proposal = proposalFrom(request, [
    item("A-NEG", "design"), item("B-COND", "write"), item("C-ZERO", "plan"), item("D-MULTI", "review"),
  ]);
  const file = writeJson(root, "p.json", proposal);
  cliOk(["kind-preview", "--project", project, "--file", file], "preview");
  cliOk(["kind-prepare", "--project", project, "--root", "ROOT"], "prepare");
  assert.deepEqual(cliOk(["kind-suggest", "--project", project, "--root", "ROOT"], "suggest after"), suggestBefore);

  const revision = store.info().revision;
  const applied = cliOk([
    "kind-apply", "--project", project, "--input", "U-REAL", "--expected-revision", String(revision),
    "--actor", "apply-tester", "--root", "ROOT",
  ], "kind-apply");
  const expectedApplied = suggestBefore.items.filter((i) => i.suggestion !== null).map((i) => ({ nodeId: i.nodeId, kind: i.suggestion }));
  const expectedSkipped = suggestBefore.items.filter((i) => i.suggestion === null).map((i) => ({ nodeId: i.nodeId, candidates: i.candidates }));
  assert.deepEqual(applied, {
    projectId: suggestBefore.projectId,
    revision: revision + (expectedApplied.length ? 1 : 0),
    rootId: "ROOT",
    applied: expectedApplied,
    skipped: expectedSkipped,
  });
  const kinds = Object.fromEntries(store.kinds().items.map((k) => [k.nodeId, k.kind]));
  assert.notEqual(kinds["C-ZERO"], "plan", "kind-apply must not adopt proposal");
  assert.notEqual(kinds["D-MULTI"], "review", "kind-apply must not adopt proposal");
});

test("CLI argument errors for the new commands", (t) => {
  const { store, project, root } = freshProject(t);
  populateUntyped(store);
  const help = cliOk(["--help"], "help");
  for (const name of ["kind-prepare", "kind-preview", "kind-confirm"]) assert.equal(typeof help.commands[name], "string");
  cliFail(["kind-preview", "--project", project], "INVALID_ARGUMENT", "preview without file");
  cliFail(["kind-preview", "--project", project, "--file", join(root, "missing.json")], "INVALID_ARGUMENT", "missing file");
  const file = writeJson(root, "p.json", proposalFrom(store.kindProposalRequest({}), [item("A-NEG", "design")]));
  const revision = store.info().revision;
  cliFail(["kind-confirm", "--project", project, "--file", file, "--expected-revision", String(revision), "--actor", "a"], "INVALID_ARGUMENT", "confirm without input");
  cliFail(["kind-confirm", "--project", project, "--file", file, "--input", "U-REAL", "--actor", "a"], "INVALID_ARGUMENT", "confirm without expected revision");
  cliFail(["kind-confirm", "--project", project, "--file", file, "--input", "U-REAL", "--expected-revision", String(revision)], "INVALID_ARGUMENT", "confirm without actor");
  cliFail(["kind-confirm", "--project", project, "--file", file, "--input", "U-REAL", "--expected-revision", String(revision + 5), "--actor", "a"], "STALE_REVISION", "confirm wrong expected revision");
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
});

test("stale: scope that grows past 100 leaves after prepare is STALE_REVISION, not the prepare limit error", (t) => {
  const { store, project } = freshProject(t);
  const changes = [];
  for (let i = 0; i < 100; i += 1) changes.push(node(`L-${String(i).padStart(3, "0")}`));
  applyNext(store, changes.slice(0, 50));
  applyNext(store, changes.slice(50));
  const request = store.kindProposalRequest({});
  assert.equal(request.items.length, 100);
  const proposal = proposalFrom(request, [item("L-000", "design")]);
  applyNext(store, [input("U-REAL"), node("M-NEW")]); // a new leaf enters the scope
  const revision = store.info().revision;
  assertThrowsCode(() => store.previewKindProposal(proposal), "STALE_REVISION", "grown scope preview");
  assertThrowsCode(
    () => store.applyKindProposal({ proposal, inputId: "U-REAL", expectedRevision: revision, actor: "t" }),
    "STALE_REVISION",
    "grown scope confirm",
  );
  assert.equal(store.info().revision, revision);
  assert.equal(kindTableExists(project), false);
});
