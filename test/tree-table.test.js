import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import test from "node:test";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { displayWidth, renderTreeTable } from "../src/tree-table.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/tree-table-cli.js", import.meta.url));

function temporaryDirectory(t, prefix = "pm-tree-table-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function temporaryProject(t, prefix = "pm-tree-table-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic tree-table project",
    objective: "Exercise only the T-063 tree-table contract",
  });
  return { root, project };
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "tree-table-test",
    reason: "exercise the frozen tree-table contract",
    changes,
  };
}

function node(id, overrides = {}) {
  return { op: "node.add", id, title: `Task ${id}`, ...overrides };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
  });
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.endsWith("\n"), true);
  assert.equal(result.stderr.slice(0, -1).includes("\n"), false);
  const payload = JSON.parse(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload;
}

function expectInvalid(operation) {
  assert.throws(operation, (error) => error?.code === "INVALID_ARGUMENT");
}

function writeJson(root, name, value) {
  const path = join(root, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function createRichProject(t) {
  const fixture = temporaryProject(t, "pm-tree-table-rich-");
  const store = new ProjectStore(fixture.project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U1",
          kind: "user",
          text: "Synthetic owner and workload confirmation",
          source: "tree-table test",
        },
        node("ROOT", { title: "Root", category: "root", acceptance: "root" }),
        node("A", {
          parentId: "ROOT",
          title: "Alpha",
          category: "build",
          state: "done",
          acceptance: "accepted Alpha",
          evidence: "verified Alpha",
        }),
        node("P", {
          parentId: "ROOT",
          title: "Parent",
          category: "group",
          acceptance: "parent acceptance",
        }),
        node("C", {
          parentId: "P",
          title: "Child",
          category: "test",
          state: "blocked",
          acceptance: "child acceptance",
        }),
        node("X", {
          parentId: "ROOT",
          title: "Cancelled",
          category: "old",
          state: "cancelled",
        }),
        { op: "owner.set", nodeId: "ROOT", owner: "Lead", inputId: "U1" },
        { op: "owner.set", nodeId: "A", owner: "Alice", inputId: "U1" },
        { op: "owner.set", nodeId: "C", owner: "Carol", inputId: "U1" },
        {
          op: "workload.propose",
          id: "WA",
          nodeId: "A",
          points: 2,
          rationale: "Synthetic Alpha estimate",
        },
        { op: "workload.confirm", id: "WA", inputId: "U1" },
        {
          op: "workload.propose",
          id: "WC",
          nodeId: "C",
          points: 5,
          rationale: "Synthetic Child estimate",
        },
        { op: "workload.confirm", id: "WC", inputId: "U1" },
      ]),
    );
  } finally {
    store.close();
  }
  return fixture;
}

test("markdown renders multiple roots and every tree connector byte-for-byte", () => {
  const table = {
    columns: ["Task", { title: "Pts", align: "right" }],
    rows: [
      {
        cells: ["Root1", ""],
        children: [
          {
            cells: ["A", "1"],
            children: [
              { cells: ["A1", "2"] },
              { cells: ["A2", "3"] },
            ],
          },
          { cells: ["B", "4"] },
        ],
      },
      {
        cells: ["Root2", ""],
        children: [{ cells: ["C", "5"] }],
      },
    ],
  };
  assert.equal(
    renderTreeTable(table, { format: "markdown" }),
    [
      "| Task | Pts |",
      "| --- | ---: |",
      "| Root1 |  |",
      "| ├─&nbsp;A | 1 |",
      "| │&nbsp;&nbsp;├─&nbsp;A1 | 2 |",
      "| │&nbsp;&nbsp;└─&nbsp;A2 | 3 |",
      "| └─&nbsp;B | 4 |",
      "| Root2 |  |",
      "| └─&nbsp;C | 5 |",
      "",
    ].join("\n"),
  );
});

test("text rendering aligns Chinese, emoji, combining marks, and right columns exactly", () => {
  const table = {
    columns: ["任务", { title: "点数", align: "right" }],
    rows: [
      {
        cells: ["中", "1"],
        children: [
          { cells: ["😀", "22"] },
          { cells: ["e\u0301", "3"] },
        ],
      },
    ],
  };
  const rendered = renderTreeTable(table, { format: "text" });
  assert.equal(
    rendered,
    ["任务   点数", "中        1", "├─ 😀    22", "└─ é      3", ""].join("\n"),
  );
  for (const line of rendered.slice(0, -1).split("\n")) {
    assert.doesNotMatch(line, / $/u);
  }
});

test("literal markdown cells escape display-changing characters and clean unsafe text", () => {
  const controls = " a\t\nb\u0085c\u0000\u0081\u061c\u200e\u202a\u2066\ud800 ";
  const punctuation = "&<>\\`*_{}[]()#+-.!|~";
  const output = renderTreeTable(
    {
      columns: [" H\nH "],
      rows: [{ cells: [controls] }, { cells: [punctuation] }],
    },
    { format: "markdown" },
  );
  assert.equal(
    output,
    [
      "| H H |",
      "| --- |",
      "| a b c������� |",
      "| &amp;&lt;&gt;\\\\\\`\\*\\_\\{\\}\\[\\]\\(\\)\\#\\+\\-\\.\\!\\|\\~ |",
      "",
    ].join("\n"),
  );
});

test("trusted markdown is preserved except for cleaning and unescaped pipe parity", () => {
  const output = renderTreeTable(
    {
      columns: ["Value"],
      rows: [
        {
          cells: [
            {
              markdown: " **ok** | `a|b` \\| \\\\| & <tag>\nnext ",
            },
          ],
        },
      ],
    },
    { format: "markdown" },
  );
  assert.equal(
    output,
    "| Value |\n| --- |\n| **ok** \\| `a\\|b` \\| \\\\\\| & <tag> next |\n",
  );
});

test("displayWidth follows graphemes, wide/fullwidth characters, emoji, and ambiguous width", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("中文Ａ"), 6);
  assert.equal(displayWidth("😀"), 2);
  assert.equal(displayWidth("👨‍👩‍👧‍👦"), 2);
  assert.equal(displayWidth("🇨🇳"), 2);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(displayWidth("\u0301"), 0);
  assert.equal(displayWidth("│─·"), 3);
  expectInvalid(() => displayWidth(1));
});

test("displayWidth counts the full East Asian wide enclosed ideographic range", () => {
  assert.equal(displayWidth("\u{1F260}"), 2);
});

test("displayWidth keeps East Asian neutral noncharacters single-width", () => {
  assert.deepEqual(
    [displayWidth("\u{2FFFE}"), displayWidth("\u{2FFFF}")],
    [1, 1],
  );
});

test("displayWidth counts Unicode 16 East Asian wide symbols", () => {
  for (const symbol of [
    "\u2630",
    "\u2637",
    "\u268A",
    "\u268F",
    "\u4DC0",
    "\u4DFF",
    "\u{1D300}",
    "\u{1D356}",
    "\u{1D360}",
    "\u{1D376}",
  ]) {
    assert.equal(displayWidth(symbol), 2, `width of ${symbol}`);
  }
});

test("displayWidth does not turn arbitrary keycap combining marks into emoji", () => {
  assert.equal(displayWidth("\u20E3"), 0);
  assert.equal(displayWidth("A\u20E3"), 1);
});

test("rendering does not mutate input and accepts plain null-prototype records", () => {
  const column = Object.assign(Object.create(null), {
    title: "Name",
    align: "left",
  });
  const cell = Object.assign(Object.create(null), { markdown: "**safe**" });
  const row = Object.assign(Object.create(null), { cells: [cell] });
  const table = Object.assign(Object.create(null), {
    columns: [column],
    rows: [row],
  });
  const before = JSON.stringify(table);
  assert.equal(
    renderTreeTable(table, { format: "markdown" }),
    "| Name |\n| --- |\n| **safe** |\n",
  );
  assert.equal(JSON.stringify(table), before);
});

test("closed validation rejects sparse arrays, accessors, unknown keys, cycles, and non-plain values", () => {
  const valid = { columns: ["A"], rows: [{ cells: [""] }] };
  const sparseColumns = new Array(1);
  const sparseRows = new Array(1);
  const accessorRows = [];
  let getterCalls = 0;
  Object.defineProperty(accessorRows, "0", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return { cells: ["x"] };
    },
  });
  const cycleRow = { cells: ["x"], children: [] };
  cycleRow.children.push(cycleRow);
  const symbolTable = { ...valid, [Symbol("extra")]: true };

  const cases = [
    () => renderTreeTable(null, { format: "markdown" }),
    () => renderTreeTable(valid, { format: "html" }),
    () => renderTreeTable({ ...valid, extra: true }, { format: "markdown" }),
    () => renderTreeTable({ columns: sparseColumns, rows: [] }, { format: "markdown" }),
    () => renderTreeTable({ columns: ["A"], rows: sparseRows }, { format: "markdown" }),
    () => renderTreeTable({ columns: ["A"], rows: accessorRows }, { format: "markdown" }),
    () => renderTreeTable({ columns: ["A"], rows: [cycleRow] }, { format: "markdown" }),
    () => renderTreeTable(symbolTable, { format: "markdown" }),
    () => renderTreeTable({ columns: [new Date()], rows: [] }, { format: "markdown" }),
    () => renderTreeTable({ columns: [""], rows: [] }, { format: "markdown" }),
    () => renderTreeTable({ columns: Array(21).fill("A"), rows: [] }, { format: "markdown" }),
    () => renderTreeTable({ columns: ["A"], rows: [{ cells: [] }] }, { format: "markdown" }),
    () => renderTreeTable({ columns: ["A"], rows: [{ cells: [{ markdown: "" }] }] }, { format: "markdown" }),
  ];
  for (const operation of cases) expectInvalid(operation);
  assert.equal(getterCalls, 0);
});

test("row and depth limits fail with INVALID_ARGUMENT instead of truncating", () => {
  const manyRows = Array.from({ length: 10_001 }, () => ({ cells: ["x"] }));
  expectInvalid(() =>
    renderTreeTable({ columns: ["A"], rows: manyRows }, { format: "text" }),
  );

  const root = { cells: ["0"] };
  let current = root;
  for (let depth = 1; depth <= 100; depth += 1) {
    const child = { cells: [String(depth)] };
    current.children = [child];
    current = child;
  }
  expectInvalid(() =>
    renderTreeTable({ columns: ["A"], rows: [root] }, { format: "text" }),
  );
});

test("json CLI emits table bytes, validates syntax first, and enforces UTF-8 and 4 MiB", (t) => {
  const root = temporaryDirectory(t, "pm-tree-table-json-");
  const table = {
    columns: ["A", { title: "N", align: "right" }],
    rows: [{ cells: ["中", "2"] }],
  };
  const file = writeJson(root, "table.json", table);
  const markdown = runCli(["json", "--file", file]);
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.equal(markdown.stderr, "");
  assert.equal(markdown.stdout, "| A | N |\n| --- | ---: |\n| 中 | 2 |\n");
  const text = runCli(["json", "--file", file, "--format", "text"]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, "A   N\n中  2\n");

  const badUtf8 = join(root, "bad-utf8.json");
  writeFileSync(badUtf8, Buffer.from([0xc3, 0x28]));
  assertFailure(runCli(["json", "--file", badUtf8]), "INVALID_ARGUMENT");

  const oversized = join(root, "oversized.json");
  writeFileSync(oversized, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  assertFailure(runCli(["json", "--file", oversized]), "INVALID_ARGUMENT");

  for (const args of [
    [],
    ["unknown"],
    ["json"],
    ["json", "--file", file, "--file", file],
    ["json", "--file", file, "--unknown", "x"],
    ["json", "--file"],
    ["json", "--file", file, "extra"],
    ["json", "--file", file, "--format", "HTML"],
  ]) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("help is one JSON line with the html-cli shape and performs no project work", () => {
  for (const args of [["--help"], ["plan", "--help"], ["json", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.endsWith("\n"), true);
    assert.equal(result.stdout.slice(0, -1).includes("\n"), false);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(payload), ["usage", "command"]);
    assert.deepEqual(Object.keys(payload.command), ["plan", "json"]);
  }
});

test("plan CLI preserves tree order and renders every requested column", (t) => {
  const { project } = createRichProject(t);
  const result = runCli([
    "plan",
    "--project",
    project,
    "--columns",
    "owner,id,leaves,points,category,state",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    [
      "| 任务 | 负责人 | ID | 叶子完成 | 点数 | 分类 | 状态 |",
      "| --- | --- | --- | ---: | ---: | --- | --- |",
      "| Root | Lead | ROOT | 1/2 |  | root | 计划中 |",
      "| ├─&nbsp;Alpha | Alice | A |  | 2 | build | 已完成 |",
      "| ├─&nbsp;Parent |  | P | 0/1 |  | group | 计划中 |",
      "| │&nbsp;&nbsp;└─&nbsp;Child | Carol | C |  | 5 | test | 受阻 |",
      "| └─&nbsp;Cancelled |  | X |  | — | old | 已取消 |",
      "",
    ].join("\n"),
  );
});

test("plan root, unfinished filtering, and depth apply in the contracted order", (t) => {
  const { project } = createRichProject(t);
  const filtered = runCli([
    "plan",
    "--project",
    project,
    "--unfinished",
    "--depth",
    "2",
    "--columns",
    "leaves,state",
    "--format",
    "text",
  ]);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(
    filtered.stdout,
    ["任务       叶子完成  状态", "Root            1/2  计划中", "└─ Parent       0/1  计划中", ""].join("\n"),
  );

  const rooted = runCli([
    "plan",
    "--project",
    project,
    "--root",
    "P",
    "--columns",
    "id,owner",
  ]);
  assert.equal(rooted.status, 0, rooted.stderr);
  assert.equal(
    rooted.stdout,
    "| 任务 | ID | 负责人 |\n| --- | --- | --- |\n| Parent | P |  |\n| └─&nbsp;Child | C | Carol |\n",
  );
  assertFailure(
    runCli(["plan", "--project", project, "--root", "MISSING"]),
    "NOT_FOUND",
  );
});

test("plan columns, depth, flags, and identifiers use exact argument rules", (t) => {
  const { project } = createRichProject(t);
  const invalidCases = [
    ["plan"],
    ["plan", "--project", project, "--project", project],
    ["plan", "--project", project, "--unfinished", "--unfinished"],
    ["plan", "--project", project, "--root", "bad id"],
    ["plan", "--project", project, "--columns", ""],
    ["plan", "--project", project, "--columns", "state,state"],
    ["plan", "--project", project, "--columns", "state,unknown"],
    ["plan", "--project", project, "--depth", "0"],
    ["plan", "--project", project, "--depth", "01"],
    ["plan", "--project", project, "--depth", "101"],
    ["plan", "--project", project, "--format", "md"],
  ];
  for (const args of invalidCases) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
});

test("empty plans contain only headings and reads leave the project database unchanged", (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-empty-");
  const dbPath = projectDatabasePath(project);
  const beforeBytes = readFileSync(dbPath);
  const store = new ProjectStore(project);
  const before = {
    info: store.info(),
    tree: store.tree(),
    history: store.history(),
  };
  store.close();

  const markdown = runCli(["plan", "--project", project]);
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.equal(
    markdown.stdout,
    "| 任务 | 状态 | 点数 |\n| --- | --- | ---: |\n",
  );
  const text = runCli(["plan", "--project", project, "--format", "text"]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, "任务  状态  点数\n");

  assert.deepEqual(readFileSync(dbPath), beforeBytes);
  const afterStore = new ProjectStore(project);
  try {
    assert.deepEqual(
      {
        info: afterStore.info(),
        tree: afterStore.tree(),
        history: afterStore.history(),
      },
      before,
    );
  } finally {
    afterStore.close();
  }
});

test("explicit depth can display a bounded prefix while an unbounded 101-level plan is rejected", (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-deep-");
  const changes = [];
  for (let index = 1; index <= 101; index += 1) {
    changes.push(
      node(`N${String(index).padStart(3, "0")}`, {
        parentId: index === 1 ? null : `N${String(index - 1).padStart(3, "0")}`,
      }),
    );
  }
  const store = new ProjectStore(project);
  try {
    store.apply(batch(1, changes));
  } finally {
    store.close();
  }

  assertFailure(runCli(["plan", "--project", project]), "INVALID_ARGUMENT");
  const bounded = runCli([
    "plan",
    "--project",
    project,
    "--depth",
    "100",
    "--columns",
    "id",
    "--format",
    "text",
  ]);
  assert.equal(bounded.status, 0, bounded.stderr);
  assert.equal(bounded.stdout.split("\n").length, 102);
  assert.match(bounded.stdout, /N100/u);
  assert.doesNotMatch(bounded.stdout, /N101/u);
});

test("depth-one plans handle a 10000-node chain with and without an explicit root", (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-deep-chain-");
  const id = (number) => `N${String(number).padStart(5, "0")}`;
  const store = new ProjectStore(project);
  try {
    for (let high = 9_999; high >= 0; high -= 200) {
      const changes = [];
      for (let number = high; number >= Math.max(0, high - 199); number -= 1) {
        changes.push(
          node(id(number), {
            parentId: number === 9_999 ? null : id(number + 1),
            title: number === 9_999 ? "Root" : "x",
          }),
        );
      }
      store.apply(batch(store.info().revision, changes));
    }
  } finally {
    store.close();
  }

  const expected = "| 任务 | ID |\n| --- | --- |\n| Root | N09999 |\n";
  for (const rootArguments of [[], ["--root", "N09999"]]) {
    const result = runCli(
      [
        "plan",
        "--project",
        project,
        ...rootArguments,
        "--depth",
        "1",
        "--columns",
        "id",
      ],
      { timeout: 60_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, expected);
  }
});

test("an early-closed stdout pipe does not print an EPIPE stack", async (t) => {
  if (process.platform === "win32") {
    t.skip("pipe close timing is platform-specific");
    return;
  }
  const root = temporaryDirectory(t, "pm-tree-table-epipe-");
  const table = {
    columns: ["A"],
    rows: Array.from({ length: 10_000 }, (_, index) => ({
      cells: [`row-${index}-${"x".repeat(120)}`],
    })),
  };
  const file = writeJson(root, "large.json", table);
  const child = spawn(process.execPath, [cliPath, "json", "--file", file], {
    cwd: repositoryRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.once("data", () => child.stdout.destroy());
  const outcome = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  assert.equal(outcome.signal, null);
  assert.equal(outcome.code, 0);
  assert.equal(stderr, "");
});
