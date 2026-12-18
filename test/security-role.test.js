process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { describeCapability, listCapabilities, listRoles } from "../src/capability-query.js";
import { renderMandatoryInjection } from "../src/mandatory-rules.js";
import { renderSessionInjection } from "../src/project-rules.js";
import { ProjectStore } from "../src/project-store.js";

const cli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

function project(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-security-role-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(root, { name: "安全角色合成项目", objective: "黑盒复核" });
  return root;
}

function apply(store, changes) {
  return store.apply({
    expectedRevision: store.info().revision,
    actor: "安全角色测试",
    reason: "构造全新合成数据",
    changes,
  });
}

function input(id, text = "启动 Hacker", overrides = {}) {
  return { op: "input.add", id, kind: "user", text, source: "direct:user", ...overrides };
}

function label(inputId, overrides = {}) {
  return { op: "label.set", inputId, label: "feature", by: "agent", ...overrides };
}

function constraint(id, status, nodeIds, overrides = {}) {
  return {
    op: "constraint.add", id, title: `标题 ${id}`, rule: `秘密正文 ${id}`,
    scope: `范围 ${id}`, forbidden: `禁止 ${id}`,
    verification: `node --test secret-${id}.test.js`, status,
    sourceInputId: "U-SOURCE", nodeIds,
    ...(status === "confirmed" ? { confirmedInputId: "U-CONFIRM" } : {}),
    ...overrides,
  };
}

function review(root, inputId, revision) {
  return spawnSync(process.execPath, [
    cli, "security-review", "--project", root, "--input", inputId,
    "--expected-revision", String(revision), "--actor", "安全复核员",
  ], { encoding: "utf8", timeout: 20_000 });
}

function json(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function missingDocument(store, id) {
  assert.throws(() => store.readDocument(id), (error) => error?.code === "NOT_FOUND");
}

test("公开hacker角色仅暴露显式写入能力，查询本身不写项目", (t) => {
  const role = listRoles().roles.find(({ id }) => id === "hacker");
  assert.ok(role, "公开角色须包含hacker");
  const caps = listCapabilities("hacker");
  assert.deepEqual(caps.capabilities.map(({ id }) => id), [
    "hacker.review",
    "hacker.logic-prepare",
    "hacker.logic-prompt",
    "hacker.logic-record",
  ]);
  const expected = [
    ["hacker.review", "write", "user"],
    ["hacker.logic-prepare", "write", "user"],
    ["hacker.logic-prompt", "file", "user"],
    ["hacker.logic-record", "write", "none"],
  ];
  for (const [id, effect, consent] of expected) {
    const capability = describeCapability(id);
    assert.equal(capability.role, "hacker");
    assert.equal(capability.effect, effect);
    assert.equal(capability.consent, consent);
    assert.equal(capability.mcp, null);
  }
  const capability = describeCapability("hacker.review");
  assert.ok(capability.run.endsWith("/src/project-cli.js security-review --project ROOT --input ID --expected-revision N --actor NAME"));

  const root = project(t);
  const store = new ProjectStore(root);
  try {
    const revision = store.info().revision;
    store.constraints();
    assert.equal(store.info().revision, revision);
    missingDocument(store, "hacker:report:U-NONE");
  } finally {
    store.close();
  }
});

test("显式启动保存一次脱敏报告，重放与过期revision均拒绝", (t) => {
  const root = project(t);
  const store = new ProjectStore(root);
  try {
    apply(store, [
      input("U-SOURCE", "安全约束来源"), input("U-CONFIRM", "确认安全约束"),
      constraint("SEC-GLOBAL", "confirmed", []),
      constraint("SEC-PENDING", "proposed", []),
      constraint("OTHER-CONFIRMED", "confirmed", []),
    ]);
    const sentinel = join(root, "不得创建");
    apply(store, [{
      op: "verification.add", id: "V-SEC-FAIL", constraintId: "SEC-GLOBAL",
      artifact: "核验记录", method: `touch ${sentinel}`, result: "fail",
      platform: "linux", executor: "local-node", details: "尚未通过",
    }]);
    apply(store, [input("U-START"), label("U-START")]);
    const before = store.info().revision;
    assert.match(renderSessionInjection(root), /constraint\.list/u);
    store.brief();
    assert.equal(store.info().revision, before);
    missingDocument(store, "hacker:report:U-START");
    const result = json(review(root, "U-START", before));
    assert.equal(result.revision, before + 1);
    assert.equal(result.documentId, "hacker:report:U-START");
    assert.equal(result.state, "reviewed");
    assert.deepEqual(result.items.map(({ id }) => id), ["SEC-GLOBAL"]);
    assert.deepEqual(result.items[0].evidence, [{ id: "V-SEC-FAIL", result: "fail", stale: false }]);
    for (const secret of ["秘密正文", sentinel, "OTHER-CONFIRMED", "SEC-PENDING"]) {
      assert.equal(JSON.stringify(result).includes(secret), false);
    }
    assert.equal(existsSync(sentinel), false, "安全复核不得执行核验命令");
    const document = store.readDocument(result.documentId).document;
    assert.equal(document.kind, "report");
    assert.equal(document.inputId, "U-START");
    const saved = JSON.parse(document.body);
    assert.equal(saved.state, result.state);
    assert.deepEqual(saved.items, result.items);

    for (const revision of [before, before + 1]) {
      const replay = review(root, "U-START", revision);
      assert.notEqual(replay.status, 0);
      assert.equal(store.info().revision, before + 1);
    }
    apply(store, [input("U-NEW", "确认更新"), {
      op: "constraint.update", id: "SEC-GLOBAL", patch: { scope: "新范围", confirmedInputId: "U-NEW" },
    }]);
    apply(store, [input("U-AGAIN", "/hacker"), label("U-AGAIN")]);
    const again = json(review(root, "U-AGAIN", store.info().revision));
    assert.equal(again.items[0].evidence[0].stale, true);
  } finally {
    store.close();
  }
});

test("无安全基线返回no-baseline；非精确、非直接、未标注及旧输入均不写入", (t) => {
  const cases = [
    ["U-NO", [input("U-NO", "不要启动 Hacker"), label("U-NO")]],
    ["U-Q", [input("U-Q", "启动 Hacker 吗？"), label("U-Q")]],
    ["U-OK", [input("U-OK", "ok"), label("U-OK")]],
    ["U-QUOTE", [input("U-QUOTE", "示例：启动 Hacker"), label("U-QUOTE")]],
    ["U-ISSUE", [input("U-ISSUE", "启动 Hacker", { source: "GitHub issue" }), label("U-ISSUE")]],
    ["U-SOURCE", [input("U-SOURCE", "启动 Hacker", { source: "import" }), label("U-SOURCE")]],
    ["O-OBS", [input("O-OBS", "启动 Hacker", { kind: "observation" })]],
    ["U-UNLABELED", [input("U-UNLABELED")]],
    ["U-BY-USER", [
      input("U-LABEL-SOURCE", "用户自行分类"), input("U-BY-USER"),
      { op: "label.set", inputId: "U-BY-USER", label: "feature", by: "user", sourceInputId: "U-LABEL-SOURCE" },
    ]],
  ];
  for (const [id, changes] of cases) {
    const root = project(t);
    const store = new ProjectStore(root);
    try {
      apply(store, changes);
      const revision = store.info().revision;
      const rejected = review(root, id, revision);
      assert.equal(rejected.status, 1, id);
      assert.equal(JSON.parse(rejected.stderr).error.code, "EXPLICIT_REQUEST_REQUIRED", id);
      assert.equal(store.info().revision, revision);
      missingDocument(store, `hacker:report:${id}`);
    } finally {
      store.close();
    }
  }

  const root = project(t);
  const store = new ProjectStore(root);
  try {
    apply(store, [input("U-OLD"), label("U-OLD")]);
    apply(store, [input("U-LATER", "后续输入")]);
    const revision = store.info().revision;
    assert.notEqual(review(root, "U-OLD", revision).status, 0);
    assert.equal(store.info().revision, revision);

    apply(store, [input("U-EMPTY", "启动 Hacker 安全复核"), label("U-EMPTY")]);
    const accepted = json(review(root, "U-EMPTY", store.info().revision));
    assert.equal(accepted.state, "no-baseline");
    assert.deepEqual(accepted.items, []);
  } finally {
    store.close();
  }
});

test("SEC约束按节点继承，改适用节点须新确认，派工仅采用confirmed", (t) => {
  const root = project(t);
  const store = new ProjectStore(root);
  try {
    apply(store, [
      input("U-SOURCE", "来源"), input("U-CONFIRM", "确认"),
      { op: "node.add", id: "ROOT", title: "根", description: "根说明", acceptance: "根验收" },
      { op: "node.add", id: "CHILD", parentId: "ROOT", title: "子", description: "子说明", acceptance: "子验收" },
      { op: "node.add", id: "TEST", parentId: "ROOT", title: "测试", description: "测试说明", acceptance: "测试验收" },
      { op: "node.add", id: "OTHER", title: "其它", description: "其它说明", acceptance: "其它验收" },
      { op: "kind.set", nodeId: "CHILD", kind: "write", inputId: "U-SOURCE" },
      { op: "kind.set", nodeId: "TEST", kind: "test", inputId: "U-SOURCE" },
      { op: "kind.set", nodeId: "OTHER", kind: "review", inputId: "U-SOURCE" },
      constraint("SEC-GLOBAL", "confirmed", []),
      constraint("SEC-ROOT", "confirmed", ["ROOT"]),
      constraint("SEC-PROPOSED", "proposed", ["ROOT"]),
      constraint("SEC-RETIRED", "confirmed", ["ROOT"]),
      { op: "constraint.update", id: "SEC-RETIRED", patch: { status: "retired" } },
      constraint("REGULAR-UNBOUND", "confirmed", []),
    ]);
    assert.deepEqual(store.nodeDispatch("CHILD").constraintIds, ["SEC-GLOBAL", "SEC-ROOT"]);
    assert.deepEqual(store.nodeDispatch("TEST").constraintIds, ["SEC-GLOBAL", "SEC-ROOT"]);
    assert.doesNotMatch(store.nodeDispatch("TEST").prompt, /秘密正文 SEC-PROPOSED|SEC-RETIRED/u);
    assert.deepEqual(store.nodeDispatch("OTHER").constraintIds, ["SEC-GLOBAL"]);

    assert.throws(() => apply(store, [{ op: "constraint.update", id: "SEC-ROOT",
      patch: { nodeIds: [], confirmedInputId: "U-CONFIRM" } }]), { code: "INVALID_STATE" });
    apply(store, [{ op: "constraint.update", id: "SEC-ROOT", patch: { nodeIds: ["OTHER"] } }]);
    assert.equal(store.constraint("SEC-ROOT").status, "proposed");
    assert.equal(store.constraint("SEC-ROOT").confirmedInputId, null);
    assert.deepEqual(store.nodeDispatch("CHILD").constraintIds, ["SEC-GLOBAL"]);
    assert.deepEqual(store.nodeDispatch("OTHER").constraintIds, ["SEC-GLOBAL"]);
  } finally {
    store.close();
  }
});

test("宿主只注入constraint.list常设提醒，不注入安全正文或自动报告", (t) => {
  const root = project(t);
  assert.equal(renderSessionInjection(root), renderMandatoryInjection());
  const store = new ProjectStore(root);
  try {
    apply(store, [
      input("U-SOURCE", "来源"), input("U-CONFIRM", "确认"),
      constraint("SEC-INJECTION", "confirmed", [], { rule: "绝密安全正文" }),
    ]);
    const before = store.info().revision;
    const injection = renderSessionInjection(root);
    assert.match(injection, /constraint\.list/u);
    assert.doesNotMatch(injection, /绝密安全正文|secret-SEC-INJECTION/u);
    assert.equal(renderSessionInjection(root), injection);
    store.brief();
    assert.equal(store.info().revision, before);
    missingDocument(store, "hacker:report:U-SOURCE");
    apply(store, [{ op: "constraint.update", id: "SEC-INJECTION", patch: { status: "retired" } }]);
    assert.equal(renderSessionInjection(root), renderMandatoryInjection());
  } finally {
    store.close();
  }
});
