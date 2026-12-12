process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import test from "node:test";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";
import { TASK_KINDS } from "../src/task-models.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const headlessCliPath = fileURLToPath(
  new URL("../src/headless-cli.js", import.meta.url),
);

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

let kindSuggestModulePromise;

async function kindSuggestModule() {
  kindSuggestModulePromise ??= import("../src/kind-suggest.js");
  const module = await kindSuggestModulePromise;
  assert.equal(typeof module.suggestKind, "function");
  assert.ok(
    module.KIND_KEYWORDS !== null &&
      typeof module.KIND_KEYWORDS === "object",
  );
  return module;
}

function temporaryRoot(t, prefix = "pm-kind-suggest-acceptance-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function freshProject(t, prefix = "pm-kind-suggest-project-") {
  const root = temporaryRoot(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic kind suggestion acceptance",
    objective: "Exercise only the published T-071 contract",
  });
  return { root, project, dbPath: projectDatabasePath(project) };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "independent-kind-suggest-tester",
    reason: "exercise the published T-071 kind suggestion contract",
    changes,
  };
}

function input(id = "U-KIND") {
  return {
    op: "input.add",
    id,
    kind: "user",
    text: `Synthetic user input ${id}`,
    source: "synthetic T-071 acceptance fixture",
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

function applyNext(store, changes) {
  return store.apply(batch(store.info().revision, changes));
}

function exactKeys(value, expected, label) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), label);
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function assertSuggestionShape(value, label = "suggestion") {
  exactKeys(value, ["suggestion", "candidates", "matches"], label);
  assert.ok(
    value.suggestion === null || TASK_KINDS.includes(value.suggestion),
    `${label}: invalid suggestion`,
  );
  assert.ok(Array.isArray(value.candidates), `${label}: candidates`);
  assert.ok(Array.isArray(value.matches), `${label}: matches`);
  for (const [index, match] of value.matches.entries()) {
    exactKeys(match, ["kind", "keyword", "field"], `${label}.matches[${index}]`);
    assert.ok(TASK_KINDS.includes(match.kind));
    assert.equal(typeof match.keyword, "string");
    assert.ok(match.field === "title" || match.field === "category");
  }
  return value;
}

function singleMatch(kind, keyword, field) {
  return {
    suggestion: kind,
    candidates: [kind],
    matches: [{ kind, keyword, field }],
  };
}

function noSuggestion() {
  return { suggestion: null, candidates: [], matches: [] };
}

function alternatingCase(value) {
  return [...value]
    .map((character, index) =>
      index % 2 === 0 ? character.toUpperCase() : character.toLowerCase(),
    )
    .join("");
}

function isEnglishKeyword(value) {
  return /^[a-z]+$/u.test(value);
}

function expectedMatches(kinds = TASK_KINDS, field = "title") {
  return kinds.flatMap((kind) =>
    EXPECTED_KEYWORDS[kind].map((keyword) => ({ kind, keyword, field })),
  );
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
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
  assert.equal(result.status, 1, `${label}: expected exit 1`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload.error;
}

function assertItemShape(item, label) {
  exactKeys(
    item,
    ["nodeId", "title", "state", "suggestion", "candidates", "matches"],
    label,
  );
  assertSuggestionShape(
    {
      suggestion: item.suggestion,
      candidates: item.candidates,
      matches: item.matches,
    },
    `${label}.classification`,
  );
}

function suggestionFixture(t, prefix = "pm-kind-suggest-fixture-") {
  const fixture = freshProject(t, prefix);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input(),
      node("ROOT", {
        title: "规划父节点",
        category: "测试",
      }),
      node("A-TITLE", {
        parentId: "ROOT",
        title: "实现 feature",
        category: "测试",
      }),
      node("B-CATEGORY", {
        parentId: "ROOT",
        title: "中性标题",
        category: "REVIEW",
        state: "in_progress",
      }),
      node("C-MULTI", {
        parentId: "ROOT",
        title: "测试与设计",
      }),
      node("D-NONE", {
        parentId: "ROOT",
        title: "中性任务",
        category: "general",
      }),
      node("E-DETAILS", {
        parentId: "ROOT",
        title: "普通任务",
        category: "general",
        description: "实现、测试、review 都只在说明里",
        acceptance: "验收 confirm 只在验收条件里",
      }),
      node("F-KINDED", {
        parentId: "ROOT",
        title: "开发已登记类型的节点",
      }),
      { op: "kind.set", nodeId: "F-KINDED", kind: "test", inputId: "U-KIND" },
      node("G-BLOCKED", {
        parentId: "ROOT",
        title: "设计但已阻塞",
        state: "blocked",
      }),
      node("H-DONE", {
        parentId: "ROOT",
        title: "测试但已完成",
        state: "done",
        evidence: "Synthetic verified evidence",
      }),
      node("I-CANCELLED", {
        parentId: "ROOT",
        title: "审查但已取消",
        state: "cancelled",
      }),
      node("J-PARENT", {
        parentId: "ROOT",
        title: "调研父节点",
      }),
      node("J-CHILD", {
        parentId: "J-PARENT",
        title: "验收 confirm",
        category: "design",
        state: "in_progress",
      }),
      node("Z-OUTSIDE", {
        title: "总结",
      }),
    ]);
    return { ...fixture, info: store.info() };
  } finally {
    store.close();
  }
}

function expectedScopedResult(info) {
  return {
    projectId: info.id,
    revision: info.revision,
    rootId: "ROOT",
    items: [
      {
        nodeId: "A-TITLE",
        title: "实现 feature",
        state: "planned",
        suggestion: "write",
        candidates: ["write"],
        matches: [
          { kind: "write", keyword: "实现", field: "title" },
          { kind: "write", keyword: "feature", field: "title" },
        ],
      },
      {
        nodeId: "B-CATEGORY",
        title: "中性标题",
        state: "in_progress",
        suggestion: "review",
        candidates: ["review"],
        matches: [{ kind: "review", keyword: "review", field: "category" }],
      },
      {
        nodeId: "C-MULTI",
        title: "测试与设计",
        state: "planned",
        suggestion: null,
        candidates: ["design", "test"],
        matches: [
          { kind: "design", keyword: "设计", field: "title" },
          { kind: "test", keyword: "测试", field: "title" },
        ],
      },
      {
        nodeId: "D-NONE",
        title: "中性任务",
        state: "planned",
        suggestion: null,
        candidates: [],
        matches: [],
      },
      {
        nodeId: "E-DETAILS",
        title: "普通任务",
        state: "planned",
        suggestion: null,
        candidates: [],
        matches: [],
      },
      {
        nodeId: "J-CHILD",
        title: "验收 confirm",
        state: "in_progress",
        suggestion: "confirm",
        candidates: ["confirm"],
        matches: [
          { kind: "confirm", keyword: "验收", field: "title" },
          { kind: "confirm", keyword: "confirm", field: "title" },
        ],
      },
    ],
  };
}

test("kind-suggest exports the contracted keyword table and a pure callable", async () => {
  const { KIND_KEYWORDS, suggestKind } = await kindSuggestModule();
  assert.equal(typeof suggestKind, "function");
  assert.equal(Object.isFrozen(KIND_KEYWORDS), true);

  const inputValue = Object.freeze({ title: "实现", category: "测试" });
  const first = assertSuggestionShape(suggestKind(inputValue));
  const second = assertSuggestionShape(suggestKind(inputValue));
  assert.deepEqual(first, second);
  assert.deepEqual(inputValue, { title: "实现", category: "测试" });
});

test("every Chinese keyword is a substring match in title and category", async () => {
  const { suggestKind } = await kindSuggestModule();
  for (const kind of TASK_KINDS) {
    for (const keyword of EXPECTED_KEYWORDS[kind].filter(
      (value) => !isEnglishKeyword(value),
    )) {
      const titleResult = assertSuggestionShape(
        suggestKind({ title: `甲${keyword}乙`, category: "general" }),
        `${kind}/${keyword}/title`,
      );
      assert.deepEqual(titleResult, singleMatch(kind, keyword, "title"));

      const categoryResult = assertSuggestionShape(
        suggestKind({ title: "普通标题", category: `甲${keyword}乙` }),
        `${kind}/${keyword}/category`,
      );
      assert.deepEqual(categoryResult, singleMatch(kind, keyword, "category"));
    }
  }
});

test("every English keyword is case-insensitive, ASCII-word bounded, and not inflectional", async () => {
  const { suggestKind } = await kindSuggestModule();
  for (const kind of TASK_KINDS) {
    for (const keyword of EXPECTED_KEYWORDS[kind].filter(isEnglishKeyword)) {
      const mixed = alternatingCase(keyword);
      assert.deepEqual(
        assertSuggestionShape(
          suggestKind({ title: `中${mixed}文`, category: "general" }),
          `${kind}/${keyword}/unicode-boundary`,
        ),
        singleMatch(kind, keyword, "title"),
      );
      assert.deepEqual(
        assertSuggestionShape(
          suggestKind({ title: "普通标题", category: `(${mixed})` }),
          `${kind}/${keyword}/category`,
        ),
        singleMatch(kind, keyword, "category"),
      );

      for (const rejected of [
        `a${keyword}`,
        `${keyword}z`,
        `0${keyword}`,
        `${keyword}9`,
        `_${keyword}`,
        `${keyword}_`,
        `${keyword}s`,
      ]) {
        assert.deepEqual(
          assertSuggestionShape(
            suggestKind({ title: rejected, category: "general" }),
            `${kind}/${keyword}/reject/${rejected}`,
          ),
          noSuggestion(),
        );
      }
    }
  }
});

test("title precedence, task-kind order, keyword order, and ambiguity are exact", async () => {
  const { suggestKind } = await kindSuggestModule();
  const allKeywords = TASK_KINDS.flatMap((kind) => EXPECTED_KEYWORDS[kind]);
  const all = assertSuggestionShape(
    suggestKind({ title: allKeywords.join(" | "), category: "general" }),
  );
  assert.deepEqual(all, {
    suggestion: null,
    candidates: [...TASK_KINDS],
    matches: expectedMatches(),
  });

  assert.deepEqual(
    assertSuggestionShape(
      suggestKind({
        title: "实现",
        category: allKeywords.filter((keyword) => keyword !== "实现").join(" | "),
      }),
    ),
    singleMatch("write", "实现", "title"),
    "any title hit must suppress every category hit",
  );

  const understandTitle = EXPECTED_KEYWORDS.understand.join(" | ");
  assert.deepEqual(
    assertSuggestionShape(
      suggestKind({ title: understandTitle, category: "设计 test" }),
    ),
    {
      suggestion: "understand",
      candidates: ["understand"],
      matches: expectedMatches(["understand"]),
    },
  );
  assert.deepEqual(
    assertSuggestionShape(suggestKind({ title: "普通任务", category: "general" })),
    noSuggestion(),
  );
});

test("ProjectStore.kindSuggestions returns only active untyped leaves in plan-tree order", (t) => {
  const fixture = suggestionFixture(t, "pm-kind-suggest-store-");
  const store = new ProjectStore(fixture.project);
  try {
    const before = {
      bytes: readFileSync(fixture.dbPath),
      info: store.info(),
      history: store.history(),
      kinds: store.kinds(),
    };
    const scoped = store.kindSuggestions({ rootId: "ROOT" });
    assert.deepEqual(scoped, expectedScopedResult(fixture.info));
    exactKeys(scoped, ["projectId", "revision", "rootId", "items"], "scoped result");
    scoped.items.forEach((item, index) => assertItemShape(item, `scoped item ${index}`));

    const global = store.kindSuggestions();
    assert.deepEqual(global, {
      ...expectedScopedResult(fixture.info),
      rootId: null,
      items: [
        ...expectedScopedResult(fixture.info).items,
        {
          nodeId: "Z-OUTSIDE",
          title: "总结",
          state: "planned",
          suggestion: "conclude",
          candidates: ["conclude"],
          matches: [{ kind: "conclude", keyword: "总结", field: "title" }],
        },
      ],
    });
    assert.deepEqual(store.kindSuggestions({ rootId: "J-CHILD" }), {
      projectId: fixture.info.id,
      revision: fixture.info.revision,
      rootId: "J-CHILD",
      items: [expectedScopedResult(fixture.info).items.at(-1)],
    });
    assert.throws(
      () => store.kindSuggestions({ rootId: "MISSING" }),
      (error) => error?.code === "NOT_FOUND",
    );

    assert.deepEqual(store.info(), before.info);
    assert.deepEqual(store.history(), before.history);
    assert.deepEqual(store.kinds(), before.kinds);
    assert.deepEqual(readFileSync(fixture.dbPath), before.bytes);
  } finally {
    store.close();
  }
});

test("suggestion reads create no kind registration or database change when the kind extension is absent", (t) => {
  const fixture = freshProject(t, "pm-kind-suggest-no-extension-");
  const store = new ProjectStore(fixture.project);
  let expected;
  try {
    applyNext(store, [
      node("ROOT", { title: "父节点" }),
      node("LEAF", {
        parentId: "ROOT",
        title: "测试",
      }),
    ]);
    const beforeBytes = readFileSync(fixture.dbPath);
    const beforeInfo = store.info();
    const beforeHistory = store.history();
    assert.deepEqual(store.kinds().items, []);

    expected = {
      projectId: beforeInfo.id,
      revision: beforeInfo.revision,
      rootId: null,
      items: [
        {
          nodeId: "LEAF",
          title: "测试",
          state: "planned",
          suggestion: "test",
          candidates: ["test"],
          matches: [{ kind: "test", keyword: "测试", field: "title" }],
        },
      ],
    };
    assert.deepEqual(store.kindSuggestions(), expected);
    assert.deepEqual(store.info(), beforeInfo);
    assert.deepEqual(store.history(), beforeHistory);
    assert.deepEqual(store.kinds().items, []);
    assert.deepEqual(readFileSync(fixture.dbPath), beforeBytes);
  } finally {
    store.close();
  }

  const beforeCli = readFileSync(fixture.dbPath);
  assert.deepEqual(
    assertCliSuccess(
      runNode(projectCliPath, ["kind-suggest", "--project", fixture.project]),
      "kind-suggest without kind extension",
    ),
    expected,
  );
  const verify = new ProjectStore(fixture.project);
  try {
    assert.deepEqual(verify.kinds().items, []);
    assert.equal(verify.info().revision, expected.revision);
  } finally {
    verify.close();
  }
  assert.deepEqual(readFileSync(fixture.dbPath), beforeCli);
});

test("project CLI exposes kind-suggest, validates arguments, emits exact JSON, scopes roots, and stays read-only", (t) => {
  const help = assertCliSuccess(runNode(projectCliPath, ["--help"]), "project help");
  assert.equal(typeof help.commands["kind-suggest"], "string");
  assert.match(help.commands["kind-suggest"], /--project ROOT/u);
  assert.match(help.commands["kind-suggest"], /--root ID/u);

  const fixture = suggestionFixture(t, "pm-kind-suggest-cli-");
  const before = readFileSync(fixture.dbPath);
  const expected = expectedScopedResult(fixture.info);
  const actual = assertCliSuccess(
    runNode(projectCliPath, [
      "kind-suggest",
      "--project",
      fixture.project,
      "--root",
      "ROOT",
    ]),
    "scoped kind-suggest CLI",
  );
  assert.deepEqual(actual, expected);
  actual.items.forEach((item, index) => assertItemShape(item, `CLI item ${index}`));
  assert.equal(JSON.stringify(actual).includes('"op":"kind.set"'), false);

  assertCliFailure(
    runNode(projectCliPath, [
      "kind-suggest",
      "--project",
      fixture.project,
      "--root",
      "MISSING",
    ]),
    "NOT_FOUND",
    "missing suggestion root",
  );
  assert.deepEqual(readFileSync(fixture.dbPath), before);
  const verify = new ProjectStore(fixture.project);
  try {
    assert.equal(verify.info().revision, fixture.info.revision);
    assert.deepEqual(
      verify.kinds().items.map(({ nodeId, kind }) => [nodeId, kind]),
      [["F-KINDED", "test"]],
    );
  } finally {
    verify.close();
  }

  const absentRoot = temporaryRoot(t, "pm-kind-suggest-cli-absent-");
  const absentProject = join(absentRoot, "uninitialized project");
  mkdirSync(absentProject);
  const invalidCases = [
    ["kind-suggest"],
    ["kind-suggest", "--project"],
    [
      "kind-suggest",
      "--project",
      absentProject,
      "--project",
      absentProject,
    ],
    ["kind-suggest", "--project", absentProject, "--root"],
    [
      "kind-suggest",
      "--project",
      absentProject,
      "--root",
      "ROOT",
      "--root",
      "ROOT",
    ],
    ["kind-suggest", "--project", absentProject, "--unknown", "x"],
    ["kind-suggest", "--project", absentProject, "extra"],
    ["kind-suggest", "--project", absentProject, "--root", "bad root"],
  ];
  for (const [index, args] of invalidCases.entries()) {
    assertCliFailure(
      runNode(projectCliPath, args),
      "INVALID_ARGUMENT",
      `invalid kind-suggest arguments ${index}`,
    );
  }
  assert.equal(existsSync(join(absentProject, ".pm")), false);
  assertCliFailure(
    runNode(projectCliPath, ["kind-suggest", "--project", absentProject]),
    "NOT_INITIALIZED",
    "uninitialized kind-suggest project",
  );
  assert.equal(existsSync(join(absentProject, ".pm")), false);
});

test("node-prompt, run, and jobs still reject an unregistered node before any worker or plan write", (t) => {
  const fixture = freshProject(t, "pm-kind-suggest-dispatch-gate-");
  const work = join(fixture.root, "work directory");
  mkdirSync(work);
  const store = new ProjectStore(fixture.project);
  let revision;
  try {
    applyNext(store, [
      node("LEAF", {
        title: "实现但尚未由用户登记类型",
      }),
    ]);
    revision = store.info().revision;
  } finally {
    store.close();
  }
  const before = readFileSync(fixture.dbPath);

  assertCliFailure(
    runNode(headlessCliPath, [
      "node-prompt",
      "--node",
      "LEAF",
      "--project",
      fixture.project,
    ]),
    "NODE_KIND_MISSING",
    "node-prompt missing kind",
  );

  const out = join(fixture.root, "run result.txt");
  assertCliFailure(
    runNode(headlessCliPath, [
      "run",
      "--node",
      "LEAF",
      "--project",
      fixture.project,
      "--cwd",
      work,
      "--mode",
      "read-only",
      "--sandbox",
      "none",
      "--timeout",
      "1",
      "--out",
      out,
    ]),
    "NODE_KIND_MISSING",
    "run missing kind",
  );
  assert.equal(existsSync(out), false);

  const jobsFile = join(fixture.root, "jobs.json");
  const outDir = join(fixture.root, "jobs output");
  writeFileSync(
    jobsFile,
    `${JSON.stringify({
      jobs: [
        {
          name: "missing-kind",
          node: "LEAF",
          project: fixture.project,
          cwd: work,
          mode: "read-only",
          sandbox: "none",
        },
      ],
    })}\n`,
  );
  assertCliFailure(
    runNode(headlessCliPath, [
      "jobs",
      "--file",
      jobsFile,
      "--out-dir",
      outDir,
    ]),
    "NODE_KIND_MISSING",
    "jobs missing kind",
  );
  assert.equal(existsSync(outDir), false);

  const verify = new ProjectStore(fixture.project);
  try {
    assert.equal(verify.info().revision, revision);
    assert.deepEqual(verify.kinds().items, []);
  } finally {
    verify.close();
  }
  assert.deepEqual(readFileSync(fixture.dbPath), before);
});
