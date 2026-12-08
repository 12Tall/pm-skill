import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { projectDatabasePath, ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const treeTableModuleUrl = new URL("../src/tree-table.js", import.meta.url).href;
const treeTableCliPath = fileURLToPath(
  new URL("../src/tree-table-cli.js", import.meta.url),
);
const projectStoreUrl = new URL("../src/project-store.js", import.meta.url).href;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

function temporaryDirectory(t, prefix = "pm-tree-table-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function temporaryProject(t, prefix = "pm-tree-table-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Synthetic tree-table acceptance project",
    objective: "Exercise only the frozen T-063 contract",
  });
  return { root, project };
}

function batch(expectedRevision, changes, reason = "exercise T-063 acceptance") {
  return {
    expectedRevision,
    actor: "independent-tree-table-tester",
    reason,
    changes,
  };
}

function input(id, text = `Synthetic input ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic T-063 acceptance source",
  };
}

function node(id, overrides = {}) {
  return {
    op: "node.add",
    id,
    title: `Task ${id}`,
    ...overrides,
  };
}

function propose(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirm(id, inputId = "UCONFIRM") {
  return { op: "workload.confirm", id, inputId };
}

function owner(nodeId, value, inputId = "UOWNER") {
  return { op: "owner.set", nodeId, owner: value, inputId };
}

function applyNext(store, changes, reason) {
  return store.apply(batch(store.info().revision, changes, reason));
}

async function treeTableExports() {
  const module = await import(treeTableModuleUrl);
  assert.equal(typeof module.renderTreeTable, "function", "renderTreeTable export");
  assert.equal(typeof module.displayWidth, "function", "displayWidth export");
  return module;
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code);
    return true;
  };
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, "value")) {
      deepFreeze(descriptor.value, seen);
    }
  }
  return Object.freeze(value);
}

function nestedTable(depth) {
  const root = { cells: ["L1"] };
  let current = root;
  for (let level = 2; level <= depth; level += 1) {
    const child = { cells: [`L${level}`] };
    current.children = [child];
    current = child;
  }
  return { columns: ["任务"], rows: [root] };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [treeTableCliPath, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output must be text`);
  assert.equal(text.endsWith("\n"), true, `${label}: final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty line`);
  assert.equal(line.includes("\n"), false, `${label}: more than one line`);
  assert.equal(line.includes("\r"), false, `${label}: CR is not allowed`);
  return JSON.parse(line);
}

function assertCliTable(result, expected, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  assert.equal(result.stdout, expected, `${label}: stdout bytes`);
}

function assertCliFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: spawn error`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function writeJson(directory, name, value) {
  const path = join(directory, name);
  writeFileSync(path, `${JSON.stringify(value)}\n`);
  return path;
}

function richProject(t, prefix = "pm-tree-table-rich-") {
  const fixture = temporaryProject(t, prefix);
  const store = new ProjectStore(fixture.project);
  try {
    applyNext(store, [
      input("UCONFIRM"),
      input("UOWNER"),
      node("AROOT", { title: "主计划", category: "项目" }),
      node("ADONE", {
        parentId: "AROOT",
        title: "已交付",
        category: "交付",
        state: "done",
        acceptance: "Synthetic accepted delivery",
        evidence: "Synthetic verified delivery",
      }),
      node("BGROUP", {
        parentId: "AROOT",
        title: "阶段",
        category: "阶段",
        state: "blocked",
      }),
      node("AACTIVE", {
        parentId: "BGROUP",
        title: "开发中",
        category: "开发",
        state: "in_progress",
        acceptance: "Synthetic active acceptance",
      }),
      node("BCANCELLED", {
        parentId: "BGROUP",
        title: "已取消项",
        category: "归档",
        state: "cancelled",
      }),
      node("CDONE", {
        parentId: "AROOT",
        title: "复核完成",
        category: "复核",
        state: "done",
        acceptance: "Synthetic accepted review",
        evidence: "Synthetic verified review",
      }),
      node("MCANCELLED", {
        title: "已取消分支",
        category: "停止",
        state: "cancelled",
      }),
      node("AOPEN", {
        parentId: "MCANCELLED",
        title: "仍开放",
        category: "遗留",
      }),
      node("ZDONE", {
        title: "完成根",
        category: "收尾",
        state: "done",
        acceptance: "Synthetic accepted root",
        evidence: "Synthetic verified root",
      }),
      propose("WADONE", "ADONE", 3),
      confirm("WADONE"),
      propose("WAACTIVE", "AACTIVE", 5),
      confirm("WAACTIVE"),
      propose("WCDONE", "CDONE", 2),
      confirm("WCDONE"),
      propose("WAOPEN", "AOPEN", 1),
      confirm("WAOPEN"),
      propose("WZDONE", "ZDONE", 8),
      confirm("WZDONE"),
      owner("AROOT", "组长"),
      owner("ADONE", "小王"),
      owner("AACTIVE", "小李🙂"),
      owner("MCANCELLED", "前负责人"),
      owner("AOPEN", "接手人"),
    ]);
  } finally {
    store.close();
  }
  return fixture;
}

function captureProject(project) {
  const dbPath = projectDatabasePath(project);
  const store = new ProjectStore(project);
  try {
    return {
      bytes: readFileSync(dbPath),
      entries: readdirSync(join(project, ".pm")).sort(),
      info: store.info(),
      tree: store.tree(),
      history: store.history({ after: 0, limit: 50 }),
      owners: store.owners(),
      workloads: ["ADONE", "AACTIVE", "CDONE", "AOPEN", "ZDONE"].map(
        (id) => store.workload(id),
      ),
    };
  } finally {
    store.close();
  }
}

function addFlatNodes(store, start, count) {
  const end = start + count;
  for (let offset = start; offset < end; offset += 200) {
    const changes = [];
    const batchEnd = Math.min(offset + 200, end);
    for (let index = offset; index < batchEnd; index += 1) {
      const id = `N${String(index).padStart(5, "0")}`;
      changes.push(node(id, { title: `n${String(index).padStart(5, "0")}` }));
    }
    applyNext(store, changes, "build a large synthetic T-063 plan");
  }
}

async function withTimeout(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${milliseconds}ms`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function terminateChild(child, label) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await withTimeout(exited, 10_000, `${label} exit`);
}

function startCoherenceWriter(project) {
  const script = `
    import { ProjectStore } from ${JSON.stringify(projectStoreUrl)};
    const wait = () => new Promise((resolve) => setTimeout(resolve, 1));
    const store = new ProjectStore(process.env.PM_PROJECT);
    let running = false;
    let variant = "A";
    let finished = false;
    const finish = (message) => {
      if (finished) return;
      finished = true;
      try { store.close(); } catch {}
      process.send(message, () => process.disconnect());
    };
    process.on("message", (message) => {
      if (message?.type === "start" && !running) {
        running = true;
        void (async () => {
          try {
            for (let index = 0; running && index < 5000; index += 1) {
              variant = variant === "A" ? "B" : "A";
              const revision = store.info().revision;
              store.apply({
                expectedRevision: revision,
                actor: "synthetic-tree-table-writer",
                reason: "toggle a title and direct owner atomically",
                changes: [
                  { op: "node.update", id: "RACE", patch: { title: \`Version \${variant}\` } },
                  { op: "owner.set", nodeId: "RACE", owner: \`Owner \${variant}\`, inputId: "UOWNER" },
                ],
              });
              await wait();
            }
            finish({ type: "done" });
          } catch (error) {
            finish({
              type: "failure",
              code: error?.code ?? null,
              message: error?.message ?? "writer failed",
            });
          }
        })();
      }
      if (message?.type === "stop") running = false;
    });
    process.send({ type: "ready" });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: { ...process.env, PM_PROJECT: project },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readyResolve;
  let readyReject;
  let doneResolve;
  let doneReject;
  let reported = false;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const done = new Promise((resolve, reject) => {
    doneResolve = resolve;
    doneReject = reject;
  });
  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve(message);
    if (message?.type === "done" || message?.type === "failure") {
      reported = true;
      doneResolve(message);
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    doneReject(error);
  });
  child.on("exit", (code, signal) => {
    if (!reported) {
      const error = new Error(
        `coherence writer exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      doneReject(error);
    }
  });
  ready.catch(() => {});
  done.catch(() => {});
  return { child, ready, done };
}

async function stopCoherenceWriter(worker) {
  try {
    if (worker.child.exitCode === null && worker.child.signalCode === null) {
      worker.child.send({ type: "stop" });
    }
    return await withTimeout(worker.done, 15_000, "coherence writer completion");
  } finally {
    await terminateChild(worker.child, "coherence writer");
  }
}

async function runWithClosedStdout(args) {
  const child = spawn(process.execPath, [treeTableCliPath, ...args], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.destroy();
  const exited = once(child, "exit");
  try {
    const [code, signal] = await withTimeout(
      exited,
      15_000,
      "tree-table closed-pipe process",
    );
    return { code, signal, stderr };
  } finally {
    await terminateChild(child, "tree-table closed-pipe process");
  }
}

const treeFixture = {
  columns: ["任务"],
  rows: [
    {
      cells: ["R1"],
      children: [
        {
          cells: ["A"],
          children: [{ cells: ["A1"] }, { cells: ["A2"] }],
        },
        { cells: ["B"], children: [{ cells: ["B1"] }] },
      ],
    },
    { cells: ["R2"], children: [{ cells: ["C"] }] },
  ],
};

const treeMarkdown =
  "| 任务 |\n" +
  "| --- |\n" +
  "| R1 |\n" +
  "| ├─&nbsp;A |\n" +
  "| │&nbsp;&nbsp;├─&nbsp;A1 |\n" +
  "| │&nbsp;&nbsp;└─&nbsp;A2 |\n" +
  "| └─&nbsp;B |\n" +
  "| &nbsp;&nbsp;&nbsp;└─&nbsp;B1 |\n" +
  "| R2 |\n" +
  "| └─&nbsp;C |\n";

const treeText =
  "任务\n" +
  "R1\n" +
  "├─ A\n" +
  "│  ├─ A1\n" +
  "│  └─ A2\n" +
  "└─ B\n" +
  "   └─ B1\n" +
  "R2\n" +
  "└─ C\n";

test("exports provide grapheme-aware display widths for CJK, fullwidth, emoji, combining text, ambiguous characters, and tree lines", async () => {
  const { displayWidth } = await treeTableExports();
  assert.equal(displayWidth(""), 0);
  assert.equal(displayWidth("A中Ａ🙂e\u0301│·Ω"), 11);
  assert.equal(displayWidth("👨‍👩‍👧‍👦🇨🇳"), 4);
  assert.equal(displayWidth("plain"), 5);
});

test("markdown rendering is byte-exact for multiple roots and non-last/last multilevel tree lines", async () => {
  const { renderTreeTable } = await treeTableExports();
  assert.equal(renderTreeTable(treeFixture, { format: "markdown" }), treeMarkdown);
});

test("text rendering is byte-exact for multiple roots and non-last/last multilevel tree lines", async () => {
  const { renderTreeTable } = await treeTableExports();
  assert.equal(renderTreeTable(treeFixture, { format: "text" }), treeText);
});

test("text columns align by display width, right-align numbers, and never retain trailing spaces", async () => {
  const { renderTreeTable } = await treeTableExports();
  const table = {
    columns: ["名", { title: "数", align: "right" }],
    rows: [
      { cells: ["中🙂", "7"] },
      { cells: ["e\u0301", "12"] },
      { cells: ["Ａ", ""] },
    ],
  };
  const expected = "名    数\n中🙂   7\ne\u0301     12\nＡ\n";
  const rendered = renderTreeTable(table, { format: "text" });
  assert.equal(rendered, expected);
  for (const line of rendered.slice(0, -1).split("\n")) {
    assert.equal(line.endsWith(" "), false, `trailing space in ${JSON.stringify(line)}`);
  }
});

test("both formats clean whitespace, C0/C1/DEL, bidi controls, and lone surrogates before rendering", async () => {
  const { renderTreeTable } = await treeTableExports();
  const controls =
    "x\u0000\u001f\u007f\u0080\u009fy\u061c\u200e\u200f\u202a\u202e\u2066\u2069z\ud800q";
  const cleanedControls = `x${"�".repeat(5)}y${"�".repeat(7)}z�q`;
  const table = {
    columns: [" \t标\n题\u2028 ", "控\u0000制"],
    rows: [{ cells: [" A\t\nB\u2028C\u2029 ", controls] }],
  };
  assert.equal(
    renderTreeTable(table, { format: "markdown" }),
    `| 标 题 | 控�制 |\n| --- | --- |\n| A B C | ${cleanedControls} |\n`,
  );
  const text = renderTreeTable(table, { format: "text" });
  assert.ok(text.includes("标 题"));
  assert.ok(text.includes("控�制"));
  assert.ok(text.includes("A B C"));
  assert.ok(text.includes(cleanedControls));
  assert.doesNotMatch(
    text,
    /[\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u,
  );
});

test("markdown string cells neutralize HTML and active markdown while trusted markdown cells preserve markup and escape only raw pipes", async () => {
  const { renderTreeTable } = await treeTableExports();
  const stringTable = {
    columns: ["T|&"],
    rows: [
      {
        cells: [
          "&<> \\ *em* _u_ ~~s~~ `c` [link](link-url) ![img](img-url) {x} # + - . ! a|b",
        ],
      },
    ],
  };
  const escaped = renderTreeTable(stringTable, { format: "markdown" });
  assert.ok(escaped.startsWith("| T\\|&amp; |\n| --- |\n| "));
  assert.ok(escaped.includes("&amp;&lt;&gt;"));
  assert.match(escaped, /(?:\\\*em|em\\\*)/u);
  assert.match(escaped, /(?:\\_u|u\\_)/u);
  assert.match(escaped, /(?:\\~|~\\~)/u);
  assert.ok(escaped.includes("\\`"), "code delimiter was not escaped");
  assert.match(
    escaped,
    /(?:\\\[link|link\\\]|\\\(link-url|link-url\\\))/u,
  );
  assert.match(
    escaped,
    /(?:!\\\[img|img\\\]|\\\(img-url|img-url\\\))/u,
  );
  assert.ok(escaped.includes("a\\|b"), "table pipe was not escaped");
  assert.ok(escaped.includes("\\\\"), "literal backslash was not escaped");
  for (const literal of ["{", "}", "#", "+", "-", ".", "!"]) {
    assert.ok(escaped.includes(literal), `string punctuation was dropped: ${literal}`);
  }

  const rawTable = {
    columns: ["任务"],
    rows: [
      {
        cells: [{ markdown: "parent" }],
        children: [
          {
            cells: [
              {
                markdown: "  **bold** | `a|b` \\| <b>x</b>  ",
              },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(
    renderTreeTable(rawTable, { format: "markdown" }),
    "| 任务 |\n| --- |\n| parent |\n| └─&nbsp;**bold** \\| `a\\|b` \\| <b>x</b> |\n",
  );
  assert.equal(
    renderTreeTable(rawTable, { format: "text" }),
    "任务\nparent\n└─ **bold** | `a|b` \\| <b>x</b>\n",
  );
});

test("renderTreeTable does not mutate deeply frozen valid input", async () => {
  const { renderTreeTable } = await treeTableExports();
  const table = {
    columns: ["任务", { title: "值", align: "right" }],
    rows: [
      {
        cells: ["root", { markdown: "**1**" }],
        children: [{ cells: ["child", "2"] }],
      },
    ],
  };
  const before = structuredClone(table);
  deepFreeze(table);
  assert.doesNotThrow(() => renderTreeTable(table, { format: "markdown" }));
  assert.doesNotThrow(() => renderTreeTable(table, { format: "text" }));
  assert.deepEqual(table, before);
});

test("renderTreeTable rejects invalid table, option, column, and array shapes without invoking accessors", async () => {
  const { renderTreeTable } = await treeTableExports();
  const valid = { columns: ["x"], rows: [] };
  const sparseColumns = [];
  sparseColumns.length = 1;
  const columnsWithProperty = ["x"];
  columnsWithProperty.extra = true;
  const symbolTable = { columns: ["x"], rows: [] };
  symbolTable[Symbol("hidden")] = true;
  const exoticColumn = Object.assign(Object.create({ inherited: true }), {
    title: "x",
    align: "left",
  });
  const exoticTable = Object.assign(Object.create({ inherited: true }), valid);

  for (const value of [
    null,
    [],
    new Date(),
    exoticTable,
    { columns: ["x"], rows: [], extra: true },
    symbolTable,
    { columns: [], rows: [] },
    { columns: Array.from({ length: 21 }, () => "x"), rows: [] },
    { columns: sparseColumns, rows: [] },
    { columns: columnsWithProperty, rows: [] },
    { columns: [""], rows: [] },
    { columns: [1], rows: [] },
    { columns: [{}], rows: [] },
    { columns: [{ title: "x" }], rows: [] },
    { columns: [{ title: "", align: "left" }], rows: [] },
    { columns: [{ title: "x", align: "center" }], rows: [] },
    { columns: [{ title: "x", align: "left", extra: true }], rows: [] },
    { columns: [exoticColumn], rows: [] },
    { columns: ["x"], rows: null },
  ]) {
    assert.throws(
      () => renderTreeTable(value, { format: "markdown" }),
      expectCode("INVALID_ARGUMENT"),
    );
  }

  for (const options of [
    null,
    [],
    {},
    { format: "html" },
    { format: "markdown", extra: true },
    Object.assign(Object.create({ inherited: true }), { format: "markdown" }),
  ]) {
    assert.throws(
      () => renderTreeTable(valid, options),
      expectCode("INVALID_ARGUMENT"),
    );
  }

  let tableGetterCalls = 0;
  const accessorTable = { rows: [] };
  Object.defineProperty(accessorTable, "columns", {
    enumerable: true,
    get() {
      tableGetterCalls += 1;
      return ["x"];
    },
  });
  assert.throws(
    () => renderTreeTable(accessorTable, { format: "markdown" }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(tableGetterCalls, 0);

  let optionGetterCalls = 0;
  const accessorOptions = {};
  Object.defineProperty(accessorOptions, "format", {
    enumerable: true,
    get() {
      optionGetterCalls += 1;
      return "markdown";
    },
  });
  assert.throws(
    () => renderTreeTable(valid, accessorOptions),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(optionGetterCalls, 0);

  const nullPrototypeTable = Object.assign(Object.create(null), {
    columns: [
      Object.assign(Object.create(null), { title: "x", align: "left" }),
    ],
    rows: [],
  });
  const nullPrototypeOptions = Object.assign(Object.create(null), {
    format: "markdown",
  });
  assert.equal(
    renderTreeTable(nullPrototypeTable, nullPrototypeOptions),
    "| x |\n| --- |\n",
  );
});

test("renderTreeTable rejects malformed rows and cells, sparse arrays, unknown properties, accessors, non-plain objects, and cycles", async () => {
  const { renderTreeTable } = await treeTableExports();
  const sparseRows = [];
  sparseRows.length = 1;
  const rowsWithProperty = [];
  rowsWithProperty.extra = true;
  const sparseCells = [];
  sparseCells.length = 1;
  const cellsWithProperty = ["x"];
  cellsWithProperty.extra = true;
  const sparseChildren = [];
  sparseChildren.length = 1;
  const exoticRow = Object.assign(Object.create({ inherited: true }), {
    cells: ["x"],
  });
  const exoticCell = Object.assign(Object.create({ inherited: true }), {
    markdown: "x",
  });

  const invalidRows = [
    sparseRows,
    rowsWithProperty,
    [null],
    [new Date()],
    [exoticRow],
    [{}],
    [{ cells: ["x"], extra: true }],
    [{ cells: [] }],
    [{ cells: ["x", "y"] }],
    [{ cells: sparseCells }],
    [{ cells: cellsWithProperty }],
    [{ cells: [1] }],
    [{ cells: [{}] }],
    [{ cells: [{ markdown: "" }] }],
    [{ cells: [{ markdown: 1 }] }],
    [{ cells: [{ markdown: "x", extra: true }] }],
    [{ cells: [exoticCell] }],
    [{ cells: ["x"], children: null }],
    [{ cells: ["x"], children: sparseChildren }],
  ];
  for (const rows of invalidRows) {
    assert.throws(
      () => renderTreeTable({ columns: ["x"], rows }, { format: "text" }),
      expectCode("INVALID_ARGUMENT"),
    );
  }

  let rowGetterCalls = 0;
  const accessorRow = {};
  Object.defineProperty(accessorRow, "cells", {
    enumerable: true,
    get() {
      rowGetterCalls += 1;
      return ["x"];
    },
  });
  assert.throws(
    () =>
      renderTreeTable(
        { columns: ["x"], rows: [accessorRow] },
        { format: "text" },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(rowGetterCalls, 0);

  let cellGetterCalls = 0;
  const accessorCell = {};
  Object.defineProperty(accessorCell, "markdown", {
    enumerable: true,
    get() {
      cellGetterCalls += 1;
      return "x";
    },
  });
  assert.throws(
    () =>
      renderTreeTable(
        { columns: ["x"], rows: [{ cells: [accessorCell] }] },
        { format: "text" },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.equal(cellGetterCalls, 0);

  const nullPrototypeCell = Object.assign(Object.create(null), {
    markdown: "**x**",
  });
  const nullPrototypeRow = Object.assign(Object.create(null), {
    cells: [nullPrototypeCell],
  });
  assert.equal(
    renderTreeTable(
      { columns: ["x"], rows: [nullPrototypeRow] },
      { format: "markdown" },
    ),
    "| x |\n| --- |\n| **x** |\n",
  );

  const cyclic = { cells: ["cycle"], children: [] };
  cyclic.children.push(cyclic);
  assert.throws(
    () =>
      renderTreeTable(
        { columns: ["x"], rows: [cyclic] },
        { format: "markdown" },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("renderTreeTable accepts exactly depth 100 and 10000 total rows, then rejects either limit plus one without truncation", async () => {
  const { renderTreeTable } = await treeTableExports();
  const depth100 = renderTreeTable(nestedTable(100), { format: "text" });
  assert.equal(depth100.split("\n").length, 102);
  assert.ok(depth100.includes("L100"));
  assert.throws(
    () => renderTreeTable(nestedTable(101), { format: "text" }),
    expectCode("INVALID_ARGUMENT"),
  );

  const rows10000 = Array.from({ length: 10_000 }, (_, index) => ({
    cells: [`R${index}`],
  }));
  const large = renderTreeTable(
    { columns: ["x"], rows: rows10000 },
    { format: "markdown" },
  );
  assert.equal(large.split("\n").length, 10_003);
  assert.ok(large.startsWith("| x |\n| --- |\n| R0 |\n"));
  assert.ok(large.endsWith("| R9999 |\n"));
  assert.throws(
    () =>
      renderTreeTable(
        {
          columns: ["x"],
          rows: [...rows10000, { cells: ["overflow"] }],
        },
        { format: "markdown" },
      ),
    expectCode("INVALID_ARGUMENT"),
  );
});

test("CLI help is one-line html-cli-shaped JSON for global and command-specific forms without opening a project", (t) => {
  const root = temporaryDirectory(t, "pm-tree-table-help-");
  const untouched = join(root, "untouched");
  mkdirSync(untouched);
  let baseline;
  for (const args of [
    ["--help"],
    ["help"],
    ["plan", "--help"],
    ["json", "--help"],
  ]) {
    const result = runCli(args, { cwd: untouched });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseSingleJsonLine(result.stdout, `help ${args.join(" ")}`);
    exactKeys(payload, ["usage", "command"], "help payload");
    assert.equal(typeof payload.usage, "string");
    assert.match(payload.usage, /tree-table-cli\.js/u);
    exactKeys(payload.command, ["plan", "json"], "help commands");
    assert.match(payload.command.plan, /^plan --project ROOT/u);
    assert.match(payload.command.json, /^json --file FILE/u);
    baseline ??= payload;
    assert.deepEqual(payload, baseline);
  }
  assert.equal(existsSync(join(untouched, ".pm")), false);
});

test("CLI json renders a direct table JSON value in default markdown and explicit text formats from the caller cwd", (t) => {
  const directory = temporaryDirectory(t, "pm-tree-table-json-");
  const file = writeJson(directory, "table.json", treeFixture);
  assertCliTable(runCli(["json", "--file", file]), treeMarkdown, "json markdown");
  assertCliTable(
    runCli(["json", "--file", "table.json", "--format", "text"], {
      cwd: directory,
    }),
    treeText,
    "json text",
  );
});

test("CLI json enforces UTF-8 JSON, regular readable input, the 4 MiB boundary, and table validation", (t) => {
  const directory = temporaryDirectory(t, "pm-tree-table-json-errors-");
  const validSource = JSON.stringify({ columns: ["x"], rows: [] });
  const exactPath = join(directory, "exact.json");
  writeFileSync(
    exactPath,
    `${validSource}${" ".repeat(MAX_JSON_BYTES - Buffer.byteLength(validSource))}`,
  );
  assert.equal(readFileSync(exactPath).byteLength, MAX_JSON_BYTES);
  assertCliTable(
    runCli(["json", "--file", exactPath]),
    "| x |\n| --- |\n",
    "exact 4 MiB JSON",
  );

  const tooLargePath = join(directory, "too-large.json");
  writeFileSync(
    tooLargePath,
    `${validSource}${" ".repeat(MAX_JSON_BYTES + 1 - Buffer.byteLength(validSource))}`,
  );
  assert.equal(readFileSync(tooLargePath).byteLength, MAX_JSON_BYTES + 1);
  assertCliFailure(
    runCli(["json", "--file", tooLargePath]),
    "INVALID_ARGUMENT",
    "JSON over 4 MiB",
  );

  const invalidUtf8 = join(directory, "invalid-utf8.json");
  writeFileSync(invalidUtf8, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]));
  const malformed = join(directory, "malformed.json");
  writeFileSync(malformed, "{not json");
  const invalidTable = writeJson(directory, "invalid-table.json", {
    columns: [],
    rows: [],
  });
  const subdirectory = join(directory, "directory.json");
  mkdirSync(subdirectory);

  for (const [label, path] of [
    ["missing file", join(directory, "missing.json")],
    ["directory input", subdirectory],
    ["invalid UTF-8", invalidUtf8],
    ["malformed JSON", malformed],
    ["invalid table", invalidTable],
  ]) {
    assertCliFailure(
      runCli(["json", "--file", path]),
      "INVALID_ARGUMENT",
      label,
    );
  }
});

test("CLI strictly rejects missing, duplicate, unknown, positional, malformed format/columns/depth/root, and misplaced flag arguments", (t) => {
  const root = temporaryDirectory(t, "pm-tree-table-cli-invalid-");
  const project = join(root, "uninitialized project");
  mkdirSync(project);
  const file = writeJson(root, "table.json", { columns: ["x"], rows: [] });
  const cases = [
    ["missing command", []],
    ["unknown command", ["unknown"]],
    ["plan missing project", ["plan"]],
    ["json missing file", ["json"]],
    ["duplicate project", ["plan", "--project", project, "--project", project]],
    ["duplicate file", ["json", "--file", file, "--file", file]],
    ["duplicate format", ["json", "--file", file, "--format", "text", "--format", "markdown"]],
    ["duplicate unfinished", ["plan", "--project", project, "--unfinished", "--unfinished"]],
    ["unknown plan option", ["plan", "--project", project, "--unknown", "x"]],
    ["unknown json option", ["json", "--file", file, "--depth", "1"]],
    ["missing project value", ["plan", "--project"]],
    ["missing file value", ["json", "--file"]],
    ["missing columns value", ["plan", "--project", project, "--columns"]],
    ["plan positional", ["plan", "--project", project, "extra"]],
    ["json positional", ["json", "--file", file, "extra"]],
    ["flag with value", ["plan", "--project", project, "--unfinished", "true"]],
    ["bad format", ["json", "--file", file, "--format", "html"]],
    ["empty columns", ["plan", "--project", project, "--columns", ""]],
    ["unknown column", ["plan", "--project", project, "--columns", "state,bogus"]],
    ["duplicate column", ["plan", "--project", project, "--columns", "state,state"]],
    ["empty column item", ["plan", "--project", project, "--columns", "state,"]],
    ["depth zero", ["plan", "--project", project, "--depth", "0"]],
    ["depth over max", ["plan", "--project", project, "--depth", "101"]],
    ["depth decimal", ["plan", "--project", project, "--depth", "1.0"]],
    ["depth leading zero", ["plan", "--project", project, "--depth", "01"]],
    ["bad root id", ["plan", "--project", project, "--root", "bad id"]],
  ];
  for (const [label, args] of cases) {
    assertCliFailure(runCli(args), "INVALID_ARGUMENT", label);
  }
  assert.equal(existsSync(join(project, ".pm")), false);
});

test("CLI plan default columns and all selectable columns are byte-exact, ordered as requested, directly owned, and read-only", (t) => {
  const { project } = richProject(t, "pm-tree-table-plan-columns-");
  const before = captureProject(project);

  const expectedDefault =
    "| 任务 | 状态 | 点数 |\n" +
    "| --- | --- | ---: |\n" +
    "| 主计划 | 计划中 |  |\n" +
    "| ├─&nbsp;已交付 | 已完成 | 3 |\n" +
    "| ├─&nbsp;阶段 | 受阻 |  |\n" +
    "| │&nbsp;&nbsp;├─&nbsp;开发中 | 进行中 | 5 |\n" +
    "| │&nbsp;&nbsp;└─&nbsp;已取消项 | 已取消 | — |\n" +
    "| └─&nbsp;复核完成 | 已完成 | 2 |\n" +
    "| 已取消分支 | 已取消 |  |\n" +
    "| └─&nbsp;仍开放 | 计划中 | 1 |\n" +
    "| 完成根 | 已完成 | 8 |\n";
  assertCliTable(
    runCli(["plan", "--project", project]),
    expectedDefault,
    "default plan columns",
  );

  const expectedAll =
    "| 任务 | 负责人 | ID | 状态 | 分类 | 点数 | 叶子完成 |\n" +
    "| --- | --- | --- | --- | --- | ---: | ---: |\n" +
    "| 主计划 | 组长 | AROOT | 计划中 | 项目 |  | 2/3 |\n" +
    "| ├─&nbsp;已交付 | 小王 | ADONE | 已完成 | 交付 | 3 |  |\n" +
    "| ├─&nbsp;阶段 |  | BGROUP | 受阻 | 阶段 |  | 0/1 |\n" +
    "| │&nbsp;&nbsp;├─&nbsp;开发中 | 小李🙂 | AACTIVE | 进行中 | 开发 | 5 |  |\n" +
    "| │&nbsp;&nbsp;└─&nbsp;已取消项 |  | BCANCELLED | 已取消 | 归档 | — |  |\n" +
    "| └─&nbsp;复核完成 |  | CDONE | 已完成 | 复核 | 2 |  |\n" +
    "| 已取消分支 | 前负责人 | MCANCELLED | 已取消 | 停止 |  | 0/1 |\n" +
    "| └─&nbsp;仍开放 | 接手人 | AOPEN | 计划中 | 遗留 | 1 |  |\n" +
    "| 完成根 |  | ZDONE | 已完成 | 收尾 | 8 |  |\n";
  assertCliTable(
    runCli([
      "plan",
      "--project",
      project,
      "--columns",
      "owner,id,state,category,points,leaves",
    ]),
    expectedAll,
    "all plan columns",
  );

  assert.deepEqual(captureProject(project), before);
});

test("CLI plan applies unfinished filtering before depth, retains cancelled ancestors, keeps full-descendant leaf counts, and recomputes visible last-child lines", (t) => {
  const { project } = richProject(t, "pm-tree-table-plan-filter-");
  const expected =
    "| 任务 | 叶子完成 | ID |\n" +
    "| --- | ---: | --- |\n" +
    "| 主计划 | 2/3 | AROOT |\n" +
    "| └─&nbsp;阶段 | 0/1 | BGROUP |\n" +
    "| 已取消分支 | 0/1 | MCANCELLED |\n" +
    "| └─&nbsp;仍开放 |  | AOPEN |\n";
  assertCliTable(
    runCli([
      "plan",
      "--project",
      project,
      "--unfinished",
      "--depth",
      "2",
      "--columns",
      "leaves,id",
    ]),
    expected,
    "unfinished depth plan",
  );
});

test("CLI plan root becomes the sole prefix-free root in text, and a missing root is NOT_FOUND", (t) => {
  const { project } = richProject(t, "pm-tree-table-plan-root-");
  assertCliTable(
    runCli([
      "plan",
      "--project",
      project,
      "--root",
      "ZDONE",
      "--columns",
      "id",
      "--format",
      "text",
    ]),
    "任务    ID\n完成根  ZDONE\n",
    "root text plan",
  );
  assertCliFailure(
    runCli(["plan", "--project", project, "--root", "MISSING"]),
    "NOT_FOUND",
    "missing plan root",
  );
});

test("CLI plan emits only headers for an empty plan and never initializes an uninitialized directory", (t) => {
  const empty = temporaryProject(t, "pm-tree-table-empty-");
  assertCliTable(
    runCli(["plan", "--project", empty.project]),
    "| 任务 | 状态 | 点数 |\n| --- | --- | ---: |\n",
    "empty plan",
  );

  const missing = join(empty.root, "not initialized");
  mkdirSync(missing);
  assertCliFailure(
    runCli(["plan", "--project", missing]),
    "NOT_INITIALIZED",
    "uninitialized plan",
  );
  assert.equal(existsSync(join(missing, ".pm")), false);
});

test("CLI plan handles depth 100, rejects an untruncated depth 101 tree as INVALID_ARGUMENT, and can explicitly truncate it", (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-deep-");
  const store = new ProjectStore(project);
  try {
    const firstHundred = [];
    for (let level = 1; level <= 100; level += 1) {
      const id = `D${String(level).padStart(3, "0")}`;
      firstHundred.push(
        node(id, {
          title: `d${String(level).padStart(3, "0")}`,
          ...(level === 1
            ? {}
            : { parentId: `D${String(level - 1).padStart(3, "0")}` }),
        }),
      );
    }
    applyNext(store, firstHundred, "build an exactly depth-100 plan");
  } finally {
    store.close();
  }

  const accepted = runCli([
    "plan",
    "--project",
    project,
    "--columns",
    "id",
    "--format",
    "text",
  ]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stderr, "");
  assert.equal(accepted.stdout.slice(0, -1).split("\n").length, 101);
  assert.ok(accepted.stdout.includes("D100"));

  const reopened = new ProjectStore(project);
  try {
    applyNext(reopened, [
      node("D101", { title: "d101", parentId: "D100" }),
    ]);
  } finally {
    reopened.close();
  }
  assertCliFailure(
    runCli([
      "plan",
      "--project",
      project,
      "--columns",
      "id",
      "--format",
      "text",
    ]),
    "INVALID_ARGUMENT",
    "depth 101 plan",
  );
  const truncated = runCli([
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
  assert.equal(truncated.status, 0, truncated.stderr);
  assert.equal(truncated.stderr, "");
  assert.equal(truncated.stdout.slice(0, -1).split("\n").length, 101);
  assert.equal(truncated.stdout.includes("D101"), false);
});

test("CLI plan renders exactly 10000 nodes iteratively and rejects node 10001 without truncating or crashing", (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-large-plan-");
  const store = new ProjectStore(project);
  try {
    addFlatNodes(store, 0, 10_000);
  } finally {
    store.close();
  }

  const accepted = runCli(
    ["plan", "--project", project, "--columns", "id", "--format", "text"],
    { timeout: 60_000 },
  );
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stderr, "");
  const lines = accepted.stdout.slice(0, -1).split("\n");
  assert.equal(lines.length, 10_001);
  assert.ok(lines[1].includes("N00000"));
  assert.ok(lines.at(-1).includes("N09999"));

  const reopened = new ProjectStore(project);
  try {
    addFlatNodes(reopened, 10_000, 1);
  } finally {
    reopened.close();
  }
  assertCliFailure(
    runCli(
      ["plan", "--project", project, "--columns", "id", "--format", "text"],
      { timeout: 60_000 },
    ),
    "INVALID_ARGUMENT",
    "10001-node plan",
  );
});

test("CLI plan never mixes a title and direct owner from different revisions during concurrent writes", async (t) => {
  const { project } = temporaryProject(t, "pm-tree-table-coherence-");
  const store = new ProjectStore(project);
  try {
    applyNext(store, [
      input("UOWNER"),
      node("RACE", { title: "Version A" }),
      owner("RACE", "Owner A"),
    ]);
  } finally {
    store.close();
  }

  const worker = startCoherenceWriter(project);
  const results = [];
  let workerReport;
  try {
    await withTimeout(worker.ready, 10_000, "coherence writer readiness");
    worker.child.send({ type: "start" });
    for (let index = 0; index < 24; index += 1) {
      results.push(
        runCli([
          "plan",
          "--project",
          project,
          "--columns",
          "owner",
        ]),
      );
    }
  } finally {
    workerReport = await stopCoherenceWriter(worker);
  }

  assert.deepEqual(workerReport, { type: "done" });
  let successes = 0;
  for (const [index, result] of results.entries()) {
    if (result.status === 0) {
      successes += 1;
      assert.equal(result.stderr, "", `coherence result ${index}: stderr`);
      const dataLine = result.stdout.slice(0, -1).split("\n")[2];
      assert.ok(
        dataLine === "| Version A | Owner A |" ||
          dataLine === "| Version B | Owner B |",
        `mixed title/owner snapshot: ${JSON.stringify(dataLine)}`,
      );
    } else {
      assertCliFailure(result, "BUSY", `coherence BUSY ${index}`);
    }
  }
  assert.ok(successes > 0, "at least one concurrent read should complete");
});

test("CLI closes cleanly without a stack trace when the downstream stdout pipe closes early", async (t) => {
  const directory = temporaryDirectory(t, "pm-tree-table-closed-pipe-");
  const file = writeJson(directory, "large-table.json", {
    columns: ["x"],
    rows: Array.from({ length: 10_000 }, (_, index) => ({
      cells: [`${index}-${"x".repeat(100)}`],
    })),
  });
  const result = await runWithClosedStdout(["json", "--file", file]);
  assert.ok(result.code === 0 || result.code === 1, `unexpected exit: ${result.code}`);
  assert.equal(result.signal, null);
  assert.doesNotMatch(result.stderr, /\n\s+at\s/u);
  assert.doesNotMatch(result.stderr, /Unhandled ['"]error['"] event/iu);
  assert.doesNotMatch(result.stderr, /node:internal\//u);
  if (result.stderr !== "") {
    const payload = parseSingleJsonLine(result.stderr, "closed-pipe stderr");
    exactKeys(payload, ["error"], "closed-pipe payload");
    exactKeys(payload.error, ["code", "message"], "closed-pipe error");
  }
});
