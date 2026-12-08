import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { KIND_KEYWORDS, suggestKind } from "../src/kind-suggest.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCli = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));

const EXPECTED_KEYWORDS = {
  understand: ["调研", "了解", "分析", "research", "investigate", "analyze"],
  design: ["设计", "design"],
  plan: ["规划", "拆分", "plan"],
  write: [
    "实现",
    "开发",
    "编写",
    "修复",
    "重构",
    "implement",
    "write",
    "fix",
    "refactor",
    "feature",
    "bug",
  ],
  test: ["测试", "test"],
  review: ["审查", "复核", "review"],
  conclude: ["总结", "结论", "summarize", "conclude"],
  confirm: ["验收", "确认", "confirm", "accept"],
};

function temporaryProject(t, prefix = "pm-kind-suggest-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const info = ProjectStore.initialize(project, {
    name: "Synthetic kind suggestions",
    objective: "Exercise only T-071",
  });
  return { root, project, info };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "kind-suggest-test",
    reason: "exercise T-071",
    changes,
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Plain ${id}`,
    description: "",
    category: "general",
    acceptance: "",
    ...overrides,
  };
}

function runCli(args) {
  return spawnSync(process.execPath, [projectCli, ...args], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function parseLine(text) {
  assert.equal(text.trim().split("\n").length, 1);
  return JSON.parse(text);
}

function expectCode(code) {
  return (error) => error?.code === code;
}

function kindTables(project) {
  const db = new DatabaseSync(projectDatabasePath(project), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC",
      )
      .all()
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().startsWith("pm_project_kind"));
  } finally {
    db.close();
  }
}

test("KIND_KEYWORDS is deeply frozen and every contracted keyword matches its kind", () => {
  assert.deepEqual(KIND_KEYWORDS, EXPECTED_KEYWORDS);
  assert.equal(Object.isFrozen(KIND_KEYWORDS), true);
  for (const keywords of Object.values(KIND_KEYWORDS)) {
    assert.equal(Object.isFrozen(keywords), true);
  }

  for (const [kind, keywords] of Object.entries(EXPECTED_KEYWORDS)) {
    for (const keyword of keywords) {
      const title = keyword.charCodeAt(0) <= 127
        ? `(${keyword.toUpperCase()})`
        : `前${keyword}后`;
      assert.deepEqual(suggestKind({ title, category: "general" }), {
        suggestion: kind,
        candidates: [kind],
        matches: [{ kind, keyword, field: "title" }],
      });
    }
  }
  assert.throws(() => suggestKind(null), expectCode("INVALID_ARGUMENT"));
  assert.throws(
    () => suggestKind({ title: "测试", category: 1 }),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("suggestKind uses title first and orders candidates and matches by the contract tables", () => {
  assert.deepEqual(
    suggestKind({
      title: "review then FIX, design, analyze, implement, test, and review again",
      category: "验收",
    }),
    {
      suggestion: null,
      candidates: ["understand", "design", "write", "test", "review"],
      matches: [
        { kind: "understand", keyword: "analyze", field: "title" },
        { kind: "design", keyword: "design", field: "title" },
        { kind: "write", keyword: "implement", field: "title" },
        { kind: "write", keyword: "fix", field: "title" },
        { kind: "test", keyword: "test", field: "title" },
        { kind: "review", keyword: "review", field: "title" },
      ],
    },
  );
  assert.deepEqual(suggestKind({ title: "实现接口", category: "测试与审查" }), {
    suggestion: "write",
    candidates: ["write"],
    matches: [{ kind: "write", keyword: "实现", field: "title" }],
  });
  assert.deepEqual(suggestKind({ title: "Release notes", category: "复核并确认" }), {
    suggestion: null,
    candidates: ["review", "confirm"],
    matches: [
      { kind: "review", keyword: "复核", field: "category" },
      { kind: "confirm", keyword: "确认", field: "category" },
    ],
  });
  assert.deepEqual(suggestKind({ title: "Release notes", category: "general" }), {
    suggestion: null,
    candidates: [],
    matches: [],
  });
});

test("English matching is ASCII case-insensitive, whole-word, and does not match inflections", () => {
  for (const title of ["TEST", "run-test!", "中文test案例"]) {
    assert.deepEqual(suggestKind({ title, category: "general" }), {
      suggestion: "test",
      candidates: ["test"],
      matches: [{ kind: "test", keyword: "test", field: "title" }],
    });
  }
  for (const title of [
    "contest",
    "pretest",
    "test2",
    "2test",
    "_test",
    "test_",
    "tests",
    "testing",
    "testCase",
  ]) {
    assert.deepEqual(suggestKind({ title, category: "general" }), {
      suggestion: null,
      candidates: [],
      matches: [],
    });
  }
  assert.deepEqual(suggestKind({ title: "BUG-feature fix", category: "general" }), {
    suggestion: "write",
    candidates: ["write"],
    matches: [
      { kind: "write", keyword: "fix", field: "title" },
      { kind: "write", keyword: "feature", field: "title" },
      { kind: "write", keyword: "bug", field: "title" },
    ],
  });
});

test("kindSuggestions returns only untyped active leaves in plan-tree order without writes", (t) => {
  const { project, info } = temporaryProject(t);
  const writer = new ProjectStore(project);
  try {
    writer.apply(batch(1, [
      node("ROOT", { title: "实现父任务" }),
      node("A-NONE", {
        parentId: "ROOT",
        description: "这里提到测试但不应读取",
        acceptance: "审查验收也不应读取",
      }),
      node("B-MULTI", { parentId: "ROOT", title: "修复并测试" }),
      node("C-CATEGORY", {
        parentId: "ROOT",
        title: "Release notes",
        category: "设计",
      }),
      node("D-ACTIVE", {
        parentId: "ROOT",
        title: "ANALYZE issue",
        state: "in_progress",
        acceptance: "ready",
      }),
      node("E-BLOCKED", {
        parentId: "ROOT",
        title: "测试 blocked",
        state: "blocked",
      }),
      node("F-DONE", {
        parentId: "ROOT",
        title: "测试 done",
        state: "done",
        acceptance: "accepted",
        evidence: "synthetic evidence",
      }),
      node("G-CANCELLED", {
        parentId: "ROOT",
        title: "测试 cancelled",
        state: "cancelled",
      }),
      node("H-PARENT", { parentId: "ROOT", title: "测试 parent" }),
      node("H-CHILD", { parentId: "H-PARENT", title: "规划 child" }),
    ]));
  } finally {
    writer.close();
  }

  assert.deepEqual(kindTables(project), []);
  const before = readFileSync(projectDatabasePath(project));
  const store = new ProjectStore(project);
  let result;
  try {
    result = store.kindSuggestions();
    assert.deepEqual(store.kindSuggestions({ rootId: "C-CATEGORY" }).items, [
      {
        nodeId: "C-CATEGORY",
        title: "Release notes",
        state: "planned",
        suggestion: "design",
        candidates: ["design"],
        matches: [{ kind: "design", keyword: "设计", field: "category" }],
      },
    ]);
    assert.throws(
      () => store.kindSuggestions({ rootId: "MISSING" }),
      expectCode("NOT_FOUND"),
    );
    assert.throws(
      () => store.kindSuggestions({ extra: true }),
      expectCode("INVALID_ARGUMENT"),
    );
  } finally {
    store.close();
  }

  assert.deepEqual(result, {
    projectId: info.id,
    revision: 2,
    rootId: null,
    items: [
      {
        nodeId: "A-NONE",
        title: "Plain A-NONE",
        state: "planned",
        suggestion: null,
        candidates: [],
        matches: [],
      },
      {
        nodeId: "B-MULTI",
        title: "修复并测试",
        state: "planned",
        suggestion: null,
        candidates: ["write", "test"],
        matches: [
          { kind: "write", keyword: "修复", field: "title" },
          { kind: "test", keyword: "测试", field: "title" },
        ],
      },
      {
        nodeId: "C-CATEGORY",
        title: "Release notes",
        state: "planned",
        suggestion: "design",
        candidates: ["design"],
        matches: [{ kind: "design", keyword: "设计", field: "category" }],
      },
      {
        nodeId: "D-ACTIVE",
        title: "ANALYZE issue",
        state: "in_progress",
        suggestion: "understand",
        candidates: ["understand"],
        matches: [
          { kind: "understand", keyword: "analyze", field: "title" },
        ],
      },
      {
        nodeId: "H-CHILD",
        title: "规划 child",
        state: "planned",
        suggestion: "plan",
        candidates: ["plan"],
        matches: [{ kind: "plan", keyword: "规划", field: "title" }],
      },
    ],
  });
  assert.deepEqual(kindTables(project), []);
  assert.deepEqual(readFileSync(projectDatabasePath(project)), before);

  assert.throws(() => store.kindSuggestions(), expectCode("CLOSED"));
});

test("registered kinds remain excluded and suggestions do not satisfy node dispatch", (t) => {
  const { project } = temporaryProject(t, "pm-kind-suggest-registered-");
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      {
        op: "input.add",
        id: "U-KIND",
        kind: "user",
        text: "Synthetic user-selected kind",
        source: "synthetic test",
      },
      node("ROOT", { title: "Root" }),
      node("A-TYPED", { parentId: "ROOT", title: "实现 typed" }),
      node("B-UNTYPED", { parentId: "ROOT", title: "测试 untyped" }),
      {
        op: "kind.set",
        nodeId: "A-TYPED",
        kind: "write",
        inputId: "U-KIND",
      },
    ]));
    assert.deepEqual(store.kindSuggestions({ rootId: "ROOT" }).items, [
      {
        nodeId: "B-UNTYPED",
        title: "测试 untyped",
        state: "planned",
        suggestion: "test",
        candidates: ["test"],
        matches: [{ kind: "test", keyword: "测试", field: "title" }],
      },
    ]);
    assert.throws(
      () => store.nodeDispatch("B-UNTYPED"),
      expectCode("NODE_KIND_MISSING"),
    );
    assert.deepEqual(store.kinds().items.map(({ nodeId }) => nodeId), ["A-TYPED"]);
    assert.equal(store.info().revision, 2);
  } finally {
    store.close();
  }
});

test("kind-suggest CLI exposes exact help, output, errors, and no revision change", (t) => {
  const { project, info } = temporaryProject(t, "pm-kind-suggest-cli-");
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, [
      node("ROOT", { title: "Root" }),
      node("TASK", { parentId: "ROOT", title: "Review feature" }),
    ]));
  } finally {
    store.close();
  }

  const helpResult = runCli(["--help"]);
  assert.equal(helpResult.status, 0, helpResult.stderr);
  assert.equal(helpResult.stderr, "");
  const help = parseLine(helpResult.stdout);
  assert.equal(help.commands["kind-suggest"], "--project ROOT [--root ID]");

  const result = runCli([
    "kind-suggest",
    "--project",
    project,
    "--root",
    "ROOT",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(parseLine(result.stdout), {
    projectId: info.id,
    revision: 2,
    rootId: "ROOT",
    items: [
      {
        nodeId: "TASK",
        title: "Review feature",
        state: "planned",
        suggestion: null,
        candidates: ["write", "review"],
        matches: [
          { kind: "write", keyword: "feature", field: "title" },
          { kind: "review", keyword: "review", field: "title" },
        ],
      },
    ],
  });

  for (const [args, code] of [
    [["kind-suggest", "--project", project, "--root", "MISSING"], "NOT_FOUND"],
    [["kind-suggest", "--project", project, "--kind", "test"], "INVALID_ARGUMENT"],
    [["kind-suggest", "--project", project, "--root", "bad id"], "INVALID_ARGUMENT"],
  ]) {
    const failed = runCli(args);
    assert.notEqual(failed.status, 0);
    assert.equal(failed.stdout, "");
    assert.equal(parseLine(failed.stderr).error.code, code);
  }

  const verify = new ProjectStore(project);
  try {
    assert.equal(verify.info().revision, 2);
    assert.deepEqual(verify.history().map(({ revision }) => revision), [1, 2]);
  } finally {
    verify.close();
  }
});
