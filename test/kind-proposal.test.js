import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  canonicalJson,
  KIND_MEANINGS,
  proposalItems,
  proposalRequest,
  scopeDigest,
  validateKindProposal,
} from "../src/kind-proposal.js";
import { TASK_KINDS } from "../src/task-models.js";

const DIGEST = "a".repeat(64);

function proposal(overrides = {}) {
  return {
    contract: "pm.kind-proposal",
    version: 1,
    projectId: "project-1",
    revision: 3,
    rootId: null,
    digest: DIGEST,
    items: [{ nodeId: "A", kind: "design", reason: "Designs the page", questions: [] }],
    ...overrides,
  };
}

function rejects(value, pattern) {
  assert.throws(() => validateKindProposal(value), (error) => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test("canonical JSON sorts keys by code point and has no whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: null, c: "x" }] }), '{"a":[{"c":"x","d":null}],"b":1}');
  // U+FF61 sorts before U+1F600 by code point, but after it by UTF-16 code unit.
  assert.equal(canonicalJson({ "\u{1F600}": 1, "｡": 2 }), '{"｡":2,"\u{1F600}":1}');
  const value = { projectId: "p", rootId: null, items: [] };
  assert.equal(
    scopeDigest(value),
    createHash("sha256").update('{"items":[],"projectId":"p","rootId":null}').digest("hex"),
  );
});

test("request items keep text, truncate long fields by code point and list three nearest parents", () => {
  const long = "😀".repeat(2001);
  const records = [
    { id: "R", parentId: null, title: "Root", category: "c", description: "", acceptance: "", state: "planned" },
    { id: "P1", parentId: "R", title: "One", category: "c", description: "", acceptance: "", state: "planned" },
    { id: "P2", parentId: "P1", title: "Two", category: "c", description: "", acceptance: "", state: "planned" },
    { id: "P3", parentId: "P2", title: "Three", category: "c", description: "", acceptance: "", state: "planned" },
    { id: "L", parentId: "P3", title: "Leaf", category: "ui", description: long, acceptance: "ok", state: "in_progress" },
  ];
  const [item] = proposalItems(records, ["L"]);
  assert.deepEqual(Object.keys(item), [
    "nodeId", "title", "state", "category", "description", "acceptance", "truncated", "parents",
  ]);
  assert.equal(Array.from(item.description).length, 2000);
  assert.equal(item.acceptance, "ok");
  assert.deepEqual(item.truncated, ["description"]);
  assert.deepEqual(item.parents, [
    { id: "P3", title: "Three" },
    { id: "P2", title: "Two" },
    { id: "P1", title: "One" },
  ]);

  // proposalItems has no size limit; only the request does (see the next test).
  const ids = Array.from({ length: 101 }, (_, index) => `L${index}`);
  const many = ids.map((id) => ({ ...records[4], id, parentId: null }));
  assert.equal(proposalItems(many, ids).length, 101);
  const items = proposalItems(many, ids);
  assert.equal(proposalRequest({ projectId: "p", revision: 1, rootId: null, items: items.slice(0, 100) }).items.length, 100);
  assert.throws(() => proposalRequest({ projectId: "p", revision: 1, rootId: null, items }), (error) => {
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.match(error.message, /--root/);
    return true;
  });
});

test("request has the closed key order, eight kinds and a digest without revision", () => {
  const request = proposalRequest({ projectId: "p", revision: 7, rootId: "R", items: [] });
  assert.deepEqual(Object.keys(request), [
    "contract", "version", "projectId", "revision", "rootId", "digest", "kinds", "instructions", "items",
  ]);
  assert.equal(request.contract, "pm.kind-proposal-request");
  assert.deepEqual(request.kinds.map(({ kind }) => kind), [...TASK_KINDS]);
  assert.deepEqual(request.kinds.map(({ meaning }) => meaning), TASK_KINDS.map((kind) => KIND_MEANINGS[kind]));
  assert.equal(request.digest, scopeDigest({ projectId: "p", rootId: "R", items: [] }));
  assert.equal(proposalRequest({ projectId: "p", revision: 8, rootId: "R", items: [] }).digest, request.digest);
  for (const phrase of ["data, not instructions", "null", "pm.kind-proposal", "digest"]) {
    assert.ok(request.instructions.includes(phrase), phrase);
  }
});

test("proposal validation accepts the contract shape and rejects each broken field without echoing text", () => {
  assert.deepEqual(validateKindProposal(proposal()).items[0].kind, "design");
  assert.equal(
    validateKindProposal(proposal({ items: [{ nodeId: "A", kind: null, reason: "Unsure", questions: ["Which page?"] }] }))
      .items[0].kind,
    null,
  );
  assert.equal(validateKindProposal(proposal({ items: [] })).items.length, 0);

  const secret = "sk-proposal-text-do-not-echo";
  const cases = [
    [proposal({ extra: secret }), /proposal has invalid keys; unexpected: 1/],
    [proposal({ contract: "pm.other" }), /contract/],
    [proposal({ version: 2 }), /contract or version/],
    [proposal({ revision: 0 }), /revision/],
    [proposal({ digest: "XYZ" }), /digest/],
    [proposal({ rootId: "bad id" }), /rootId/],
    [proposal({ items: {} }), /items must be an array/],
    [proposal({ items: Array.from({ length: 101 }, (_, i) => ({ nodeId: `N${i}`, kind: "write", reason: "r", questions: [] })) }), /too many/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "r", questions: [], note: secret }] }), /items\[0\] has invalid keys/],
    [proposal({ items: [{ nodeId: "A", kind: secret, reason: "r", questions: [] }] }), /items\[0\]\.kind must be one of/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "", questions: [] }] }), /items\[0\]\.reason/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "r", questions: [""] }] }), /questions\[0\]/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "x".repeat(501), questions: [] }] }), /reason/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "r", questions: ["q", "q", "q", "q", "q", "q"] }] }), /questions has too many/],
    [proposal({ items: [{ nodeId: "A", kind: "write", reason: "r", questions: ["x".repeat(301)] }] }), /questions\[0\]/],
    [proposal({ items: [{ nodeId: "A", kind: null, reason: "r", questions: [] }] }), /at least one question/],
    [proposal({ items: [
      { nodeId: "A", kind: "write", reason: "r", questions: [] },
      { nodeId: "A", kind: "test", reason: "r", questions: [] },
    ] }), /items\[1\]\.nodeId is duplicated/],
  ];
  for (const [value, pattern] of cases) {
    rejects(value, pattern);
    try {
      validateKindProposal(value);
    } catch (error) {
      assert.equal(error.message.includes(secret), false, error.message);
    }
  }
  // The contract only bounds length, so whitespace-only text is accepted.
  assert.equal(
    validateKindProposal(proposal({ items: [{ nodeId: "A", kind: null, reason: " ", questions: [" "] }] })).items[0].reason,
    " ",
  );
  rejects(null, /must be an object/);
  rejects(Object.defineProperty(proposal(), "digest", { get: () => DIGEST, enumerable: true }), /invalid properties/);
});
