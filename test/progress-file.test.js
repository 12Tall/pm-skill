import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  PROGRESS_MARKER,
  readProgressSnapshot,
  renderProgressFile,
  renderProgressSummary,
  writeProgressFile,
} from "../src/progress-file.js";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/progress-cli.js", import.meta.url));
const REVISION_TIME = "2026-04-05T06:07:08.000Z";
const READY_ROOT_SUMMARY_PATTERN =
  /\| 根节点 \| Root @\u200balice \\\| &lt;root&gt; \| 2 \| 5 \| 40% \|/u;

function temporaryDirectory(t, prefix = "pm-progress-file-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function temporaryProject(t, prefix = "pm-progress-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "SECRET-PROJECT-NAME",
    objective: "SECRET-PROJECT-OBJECTIVE",
  });
  return { root, project };
}

function batch(expectedRevision, changes, reason = "SECRET-HISTORY-REASON") {
  return {
    expectedRevision,
    actor: "SECRET-HISTORY-ACTOR",
    reason,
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
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseLine(text) {
  assert.equal(text.endsWith("\n"), true);
  assert.equal(text.slice(0, -1).includes("\n"), false);
  assert.equal(text.includes("\r"), false);
  return JSON.parse(text);
}

function assertFailure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const payload = parseLine(result.stderr);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.deepEqual(Object.keys(payload.error), ["code", "message"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
  return payload;
}

function setRevisionTime(project, revision, value = REVISION_TIME) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_meta SET updated_at = ? WHERE id = 1").run(value);
    db.prepare(
      "UPDATE pm_project_history SET created_at = ? WHERE revision = ?",
    ).run(value, revision);
  } finally {
    db.close();
  }
}

function richProject(t) {
  const fixture = temporaryProject(t, "pm-progress-rich-");
  const store = new ProjectStore(fixture.project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-SECRET-SOURCE-ID",
          kind: "user",
          text: "SECRET-INPUT-TEXT",
          source: "SECRET-INPUT-SOURCE",
        },
        {
          op: "input.add",
          id: "O-SECRET-SOURCE-ID",
          kind: "observation",
          text: "SECRET-OBSERVATION-TEXT",
          source: "SECRET-OBSERVATION-SOURCE",
        },
        {
          op: "fact.set",
          key: "F-SECRET",
          value: "SECRET-FACT-VALUE",
          certainty: "observed",
          inputId: "O-SECRET-SOURCE-ID",
        },
        {
          op: "question.add",
          id: "Q-SECRET",
          text: "SECRET-QUESTION-TEXT",
          inputId: "U-SECRET-SOURCE-ID",
        },
        node("ROOT-ONE", {
          title: "Root @alice | <root>",
          description: "SECRET-ROOT-DESCRIPTION",
          acceptance: "SECRET-ROOT-ACCEPTANCE",
          inputId: "U-SECRET-SOURCE-ID",
        }),
        node("DONE", {
          parentId: "ROOT-ONE",
          title: "Done task",
          description: "SECRET-DONE-DESCRIPTION",
          state: "done",
          acceptance: "SECRET-DONE-ACCEPTANCE",
          evidence: "SECRET-DONE-EVIDENCE",
          inputId: "U-SECRET-SOURCE-ID",
        }),
        node("ACTIVE", {
          parentId: "ROOT-ONE",
          title: "Active @bob task",
          description: "SECRET-ACTIVE-DESCRIPTION",
          acceptance: "SECRET-ACTIVE-ACCEPTANCE",
          evidence: "SECRET-ACTIVE-EVIDENCE",
          inputId: "U-SECRET-SOURCE-ID",
          questionIds: ["Q-SECRET"],
        }),
        node("CANCELLED", {
          parentId: "ROOT-ONE",
          title: "Cancelled task",
          description: "SECRET-CANCELLED-DESCRIPTION",
          state: "cancelled",
          acceptance: "SECRET-CANCELLED-ACCEPTANCE",
          evidence: "SECRET-CANCELLED-EVIDENCE",
          inputId: "U-SECRET-SOURCE-ID",
        }),
        node("ROOT-TWO", {
          title: "Missing weights root",
          state: "blocked",
          description: "SECRET-SECOND-ROOT-DESCRIPTION",
        }),
        node("MISSING", {
          parentId: "ROOT-TWO",
          title: "Missing weight task",
          description: "SECRET-MISSING-DESCRIPTION",
        }),
        node("ROOT-THREE", {
          title: "Cancelled root",
          state: "cancelled",
          description: "SECRET-THIRD-ROOT-DESCRIPTION",
        }),
        {
          op: "owner.set",
          nodeId: "ACTIVE",
          owner: "SECRET-OWNER",
          inputId: "U-SECRET-SOURCE-ID",
        },
        {
          op: "ledger.add",
          id: "L-SECRET",
          kind: "risk",
          title: "SECRET-LEDGER-TITLE",
          inputId: "U-SECRET-SOURCE-ID",
          nodeIds: ["ACTIVE"],
        },
        {
          op: "workload.propose",
          id: "W-DONE",
          nodeId: "DONE",
          points: 2,
          rationale: "SECRET-DONE-RATIONALE",
        },
        {
          op: "workload.confirm",
          id: "W-DONE",
          inputId: "U-SECRET-SOURCE-ID",
        },
        {
          op: "workload.propose",
          id: "W-ACTIVE",
          nodeId: "ACTIVE",
          points: 3,
          rationale: "SECRET-ACTIVE-RATIONALE",
        },
        {
          op: "workload.confirm",
          id: "W-ACTIVE",
          inputId: "U-SECRET-SOURCE-ID",
        },
      ]),
    );
  } finally {
    store.close();
  }
  setRevisionTime(fixture.project, 2);
  return fixture;
}

function generatedSnapshot(project) {
  const store = new ProjectStore(project);
  try {
    const snapshot = readProgressSnapshot(store);
    return { snapshot, markdown: renderProgressFile(snapshot) };
  } finally {
    store.close();
  }
}

test("rendered snapshot has the contracted order, root progress, state counts, tree tables, escaping, and omissions", (t) => {
  const fixture = richProject(t);
  const { snapshot, markdown } = generatedSnapshot(fixture.project);

  assert.equal(snapshot.revision, 2);
  assert.equal(snapshot.date, "2026-04-05");
  assert.equal(markdown.startsWith(`${PROGRESS_MARKER}\n# 进度\n`), true);
  assert.equal(markdown.endsWith("\n"), true);
  assert.equal(markdown.slice(0, -1).endsWith("\n"), false);
  assert.equal(markdown.includes("\r"), false);
  assert.ok(markdown.indexOf("## 未完成") < markdown.indexOf("## 全部任务"));
  assert.match(markdown, /\| 计划版本 \| 2 \|/u);
  assert.match(markdown, /\| UTC 日期 \| 2026-04-05 \|/u);
  assert.match(markdown, READY_ROOT_SUMMARY_PATTERN);
  assert.match(
    markdown,
    /\| 根节点 \| Missing weights root \| — \| — \| — \|/u,
  );
  assert.match(
    markdown,
    /\| 根节点 \| Cancelled root \| 0 \| 0 \| — \|/u,
  );
  for (const [label, count] of [
    ["计划中", 3],
    ["进行中", 0],
    ["受阻", 1],
    ["已完成", 1],
    ["已取消", 2],
  ]) {
    assert.match(markdown, new RegExp(`\\| 节点状态 \\| ${label} \\|  \\|  \\|  \\| ${count} \\|`, "u"));
  }

  const unfinished = markdown.slice(
    markdown.indexOf("## 未完成"),
    markdown.indexOf("## 全部任务"),
  );
  assert.ok(unfinished.includes("Root @\u200balice"));
  assert.ok(unfinished.includes("Active @\u200bbob task"));
  assert.ok(unfinished.includes("Missing weights root"));
  assert.ok(unfinished.includes("Missing weight task"));
  assert.equal(unfinished.includes("Done task"), false);
  assert.equal(unfinished.includes("Cancelled task"), false);
  assert.equal(unfinished.includes("Cancelled root"), false);
  assert.match(markdown, /\| └─&nbsp;Done task \| 已完成 \| 2 \|/u);
  assert.match(markdown, /\| ├─&nbsp;Active @\u200bbob task \| 计划中 \| 3 \|/u);
  assert.match(markdown, /\| ├─&nbsp;Cancelled task \| 已取消 \| — \|/u);
  assert.equal(markdown.includes("@alice"), false);
  assert.equal(markdown.includes("@bob"), false);

  for (const forbidden of [
    "SECRET-PROJECT-NAME",
    "SECRET-PROJECT-OBJECTIVE",
    "SECRET-INPUT-TEXT",
    "SECRET-INPUT-SOURCE",
    "SECRET-OBSERVATION-TEXT",
    "SECRET-OBSERVATION-SOURCE",
    "SECRET-FACT-VALUE",
    "SECRET-QUESTION-TEXT",
    "SECRET-ROOT-DESCRIPTION",
    "SECRET-DONE-ACCEPTANCE",
    "SECRET-DONE-EVIDENCE",
    "SECRET-OWNER",
    "SECRET-LEDGER-TITLE",
    "SECRET-DONE-RATIONALE",
    "U-SECRET-SOURCE-ID",
    "O-SECRET-SOURCE-ID",
    "SECRET-HISTORY-REASON",
    "SECRET-HISTORY-ACTOR",
    fixture.project,
    projectDatabasePath(fixture.project),
  ]) {
    assert.equal(markdown.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test("missing weights explain the leaf count and confirmation next step in write and show", () => {
  const input = {
    revision: 3,
    date: "2026-12-12",
    nodes: [],
    roots: [
      {
        id: "MISSING",
        title: "Missing @alice | <root>",
        progress: {
          status: "missing_weights",
          missingWeightIds: ["A", "B"],
          scopeConflictIds: [],
        },
      },
    ],
  };

  for (const markdown of [renderProgressFile(input), renderProgressSummary(input)]) {
    assert.match(
      markdown,
      /## 没有百分比的原因\n\n\| 根节点 \| 原因 \| 叶子数 \| 下一步 \|\n\| --- \| --- \| ---: \| --- \|/u,
    );
    assert.match(
      markdown,
      /\| Missing @​alice \\\| &lt;root&gt; \| 缺已确认权重 \| 2 \| `workload\.propose`后由用户`workload\.confirm` \|/u,
    );
    assert.ok(
      markdown.indexOf("## 没有百分比的原因") < markdown.indexOf("## 未完成"),
    );
  }
});

test("scope conflicts explain the conflicting leaf count in root order", () => {
  const input = {
    revision: 4,
    date: "2026-12-12",
    nodes: [],
    roots: [
      {
        id: "READY",
        title: "Ready",
        progress: {
          status: "ready",
          completedPoints: 1,
          totalPoints: 1,
          percentage: 100,
          missingWeightIds: [],
          scopeConflictIds: [],
        },
      },
      {
        id: "CONFLICT",
        title: "Conflict root",
        progress: {
          status: "scope_conflict",
          missingWeightIds: [],
          scopeConflictIds: ["C1", "C2", "C3"],
        },
      },
    ],
  };

  const markdown = renderProgressFile(input);
  const section = markdown.slice(
    markdown.indexOf("## 没有百分比的原因"),
    markdown.indexOf("## 未完成"),
  );
  assert.doesNotMatch(section, /\| Ready \|/u);
  assert.match(
    section,
    /\| Conflict root \| 范围冲突 \| 3 \| 取消冲突叶子或恢复已取消祖先 \|/u,
  );
});

test("more than ten missing-weight roots keep ten rows and summarize the rest in write and show", () => {
  const roots = Array.from({ length: 12 }, (_, index) => ({
    id: `ROOT-${index + 1}`,
    title: `Root ${index + 1}`,
    progress: {
      status: "missing_weights",
      missingWeightIds: Array.from(
        { length: index < 10 ? 1 : index - 8 },
        (__, leafIndex) => `M-${index + 1}-${leafIndex + 1}`,
      ),
      scopeConflictIds: [],
    },
  }));
  const input = { revision: 5, date: "2026-12-13", nodes: [], roots };

  for (const markdown of [renderProgressFile(input), renderProgressSummary(input)]) {
    const section = markdown.slice(
      markdown.indexOf("## 没有百分比的原因"),
      markdown.indexOf("## 未完成"),
    );
    for (let index = 1; index <= 10; index += 1) {
      assert.match(
        section,
        new RegExp(`\\| Root ${index} \\| 缺已确认权重 \\| 1 \\|`, "u"),
      );
    }
    assert.doesNotMatch(section, /\| Root 11 \|/u);
    assert.doesNotMatch(section, /\| Root 12 \|/u);
    assert.match(
      section,
      /\| 其余2个根节点 \| 缺已确认权重 \| 5 \| 逐个查看：`project-cli progress --root ID` \|/u,
    );
  }
});

test("exactly ten gap roots keep the uncapped table bytes in write and show", () => {
  const roots = Array.from({ length: 10 }, (_, index) => ({
    id: `ROOT-${index + 1}`,
    title: `Root ${index + 1}`,
    progress: {
      status: index % 2 === 0 ? "missing_weights" : "scope_conflict",
      missingWeightIds: index % 2 === 0 ? [`M-${index + 1}`] : [],
      scopeConflictIds: index % 2 === 0 ? [] : [`C-${index + 1}`],
    },
  }));
  const expected = [
    "| 根节点 | 原因 | 叶子数 | 下一步 |",
    "| --- | --- | ---: | --- |",
    ...roots.map((root) =>
      root.progress.status === "missing_weights"
        ? `| ${root.title} | 缺已确认权重 | 1 | \`workload.propose\`后由用户\`workload.confirm\` |`
        : `| ${root.title} | 范围冲突 | 1 | 取消冲突叶子或恢复已取消祖先 |`,
    ),
  ].join("\n");
  const input = { revision: 6, date: "2026-12-13", nodes: [], roots };

  for (const markdown of [renderProgressFile(input), renderProgressSummary(input)]) {
    const start = markdown.indexOf("| 根节点 | 原因 | 叶子数 | 下一步 |");
    const end = markdown.indexOf("\n\n## 未完成", start);
    assert.equal(markdown.slice(start, end), expected);
    assert.doesNotMatch(markdown, /其余\d+个根节点/u);
  }
});

test("summarized reasons use fixed order when the remainder mixes both reasons", () => {
  const roots = Array.from({ length: 10 }, (_, index) => ({
    id: `VISIBLE-${index + 1}`,
    title: `Visible ${index + 1}`,
    progress: {
      status: "missing_weights",
      missingWeightIds: [`M-${index + 1}`],
      scopeConflictIds: [],
    },
  }));
  roots.push(
    {
      id: "REST-CONFLICT",
      title: "Rest conflict",
      progress: {
        status: "scope_conflict",
        missingWeightIds: [],
        scopeConflictIds: ["C-1", "C-2", "C-3"],
      },
    },
    {
      id: "REST-MISSING",
      title: "Rest missing",
      progress: {
        status: "missing_weights",
        missingWeightIds: ["M-11", "M-12"],
        scopeConflictIds: [],
      },
    },
  );
  const input = { revision: 7, date: "2026-12-13", nodes: [], roots };

  for (const markdown of [renderProgressFile(input), renderProgressSummary(input)]) {
    assert.match(
      markdown,
      /\| 其余2个根节点 \| 缺已确认权重、范围冲突 \| 5 \| 逐个查看：`project-cli progress --root ID` \|/u,
    );
  }
});

test("ready and empty roots keep the previous write and show bytes", () => {
  const input = {
    revision: 5,
    date: "2026-12-12",
    nodes: [],
    roots: [
      {
        id: "READY",
        title: "Ready",
        progress: {
          status: "ready",
          completedPoints: 1,
          totalPoints: 2,
          percentage: 50,
          missingWeightIds: [],
          scopeConflictIds: [],
        },
      },
      {
        id: "EMPTY",
        title: "Empty",
        progress: {
          status: "empty",
          missingWeightIds: [],
          scopeConflictIds: [],
        },
      },
    ],
  };
  const summary = [
    "| 汇总项 | 名称/值 | 已完成点数 | 总点数 | 百分比 | 节点数 |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    "| 计划版本 | 5 |  |  |  |  |",
    "| UTC 日期 | 2026-12-12 |  |  |  |  |",
    "| 根节点 | Ready | 1 | 2 | 50% |  |",
    "| 根节点 | Empty | 0 | 0 | — |  |",
    "| 节点状态 | 计划中 |  |  |  | 0 |",
    "| 节点状态 | 进行中 |  |  |  | 0 |",
    "| 节点状态 | 受阻 |  |  |  | 0 |",
    "| 节点状态 | 已完成 |  |  |  | 0 |",
    "| 节点状态 | 已取消 |  |  |  | 0 |",
  ].join("\n");
  const expectedShow = ["# 进度", "", summary, "", "## 未完成", "", "无", ""].join("\n");
  const expectedFile = [
    PROGRESS_MARKER,
    "# 进度",
    "",
    "此文件是由计划库生成的快照，不是备份，不要手改。",
    "",
    summary,
    "",
    "## 未完成",
    "",
    "无",
    "",
    "## 全部任务",
    "",
    "| 任务 | 状态 | 点数 |",
    "| --- | --- | ---: |",
    "",
  ].join("\n");

  assert.equal(renderProgressSummary(input), expectedShow);
  assert.equal(renderProgressFile(input), expectedFile);
  assert.doesNotMatch(expectedFile, /## 没有百分比的原因/u);
});

test("root summary assertion rejects incorrect totals and percentages", () => {
  const markdown = renderProgressFile({
    revision: 2,
    date: "2026-04-05",
    nodes: [
      {
        id: "R",
        title: "Root @alice | <root>",
        state: "done",
        effectivePoints: 2,
        children: [],
      },
    ],
    roots: [
      {
        id: "R",
        title: "Root @alice | <root>",
        progress: {
          status: "ready",
          completedPoints: 2,
          totalPoints: 2,
          percentage: 100,
        },
      },
    ],
  });

  assert.doesNotMatch(markdown, READY_ROOT_SUMMARY_PATTERN);
});

test("concurrent identical write is not reported or performed twice", (t) => {
  const directory = temporaryDirectory(t, "pm-progress-identical-race-");
  const out = join(directory, "PROGRESS.md");
  const contents = `${PROGRESS_MARKER}\nnew\n`;
  const originalWrite = fs.writeFileSync;
  let armed = true;
  let otherChanged;
  let otherInode;

  writeFileSync(out, `${PROGRESS_MARKER}\nold\n`);
  try {
    fs.writeFileSync = (...args) => {
      const result = Reflect.apply(originalWrite, fs, args);
      if (armed) {
        armed = false;
        otherChanged = writeProgressFile(out, contents);
        otherInode = statSync(out, { bigint: true }).ino;
      }
      return result;
    };
    syncBuiltinESMExports();

    const changed = writeProgressFile(out, contents);
    assert.equal(otherChanged, true);
    assert.equal(changed, false);
    assert.equal(statSync(out, { bigint: true }).ino, otherInode);
  } finally {
    fs.writeFileSync = originalWrite;
    syncBuiltinESMExports();
  }
});

test("a valid 255-byte output basename can be replaced atomically", (t) => {
  const directory = temporaryDirectory(t, "pm-progress-long-name-");
  const out = join(directory, "x".repeat(255));
  const contents = `${PROGRESS_MARKER}\nnew\n`;

  try {
    writeFileSync(out, `${PROGRESS_MARKER}\nold\n`);
  } catch (error) {
    if (error?.code === "ENAMETOOLONG") {
      t.skip("the temporary filesystem does not support 255-byte basenames");
      return;
    }
    throw error;
  }

  assert.equal(writeProgressFile(out, contents), true);
  assert.equal(readFileSync(out, "utf8"), contents);
});

test("write is atomic and idempotent while check uses exit 0 or 2 without rewriting", (t) => {
  const fixture = richProject(t);
  const out = join(fixture.project, "PROGRESS.md");

  const first = runCli(["write", "--project", fixture.project]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, "");
  const firstPayload = parseLine(first.stdout);
  assert.deepEqual(Object.keys(firstPayload), ["out", "revision", "changed", "bytes"]);
  assert.deepEqual(firstPayload, {
    out,
    revision: 2,
    changed: true,
    bytes: readFileSync(out).length,
  });
  const expected = readFileSync(out);
  const initialStat = statSync(out);

  const second = runCli(["write", "--project", fixture.project]);
  assert.equal(second.status, 0, second.stderr);
  const secondPayload = parseLine(second.stdout);
  assert.equal(secondPayload.changed, false);
  const secondStat = statSync(out);
  assert.equal(secondStat.ino, initialStat.ino);
  assert.equal(secondStat.mtimeMs, initialStat.mtimeMs);
  assert.deepEqual(readFileSync(out), expected);

  const current = runCli(["check", "--project", fixture.project]);
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.stderr, "");
  assert.deepEqual(parseLine(current.stdout), {
    out,
    revision: 2,
    current: true,
  });

  writeFileSync(out, Buffer.concat([expected, Buffer.from("changed\n")]));
  const staleBytes = readFileSync(out);
  const stale = runCli(["check", "--project", fixture.project]);
  assert.equal(stale.status, 2, stale.stderr);
  assert.equal(stale.stderr, "");
  assert.deepEqual(parseLine(stale.stdout), {
    out,
    revision: 2,
    current: false,
  });
  assert.deepEqual(readFileSync(out), staleBytes);

  const repaired = runCli(["write", "--project", fixture.project]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(parseLine(repaired.stdout).changed, true);
  assert.deepEqual(readFileSync(out), expected);
  assert.equal(
    readdirSync(fixture.project).some((name) => name.endsWith(".tmp")),
    false,
  );
});

test("explicit relative outputs resolve from cwd and missing files are reported as not current", (t) => {
  const fixture = richProject(t);
  const cwd = temporaryDirectory(t, "pm-progress-cwd-");
  const relative = join("nested", "STATUS.md");
  mkdirSync(join(cwd, "nested"));
  const out = resolve(cwd, relative);

  const missing = runCli(
    ["check", "--project", fixture.project, "--out", relative],
    { cwd },
  );
  assert.equal(missing.status, 2, missing.stderr);
  assert.deepEqual(parseLine(missing.stdout), {
    out,
    revision: 2,
    current: false,
  });

  const written = runCli(
    ["write", "--project", fixture.project, "--out", relative],
    { cwd },
  );
  assert.equal(written.status, 0, written.stderr);
  assert.equal(parseLine(written.stdout).out, out);
  assert.equal(readFileSync(out, "utf8").startsWith(PROGRESS_MARKER), true);
});

test("unmarked existing files are never overwritten, while check only reports a mismatch", (t) => {
  const fixture = richProject(t);
  const out = join(fixture.root, "existing.md");
  for (const contents of [
    "human notes\n",
    `human notes\n${PROGRESS_MARKER}\n`,
  ]) {
    writeFileSync(out, contents);
    const before = readFileSync(out);
    assertFailure(
      runCli(["write", "--project", fixture.project, "--out", out]),
      "FILE_EXISTS",
    );
    assert.deepEqual(readFileSync(out), before);
    const checked = runCli(["check", "--project", fixture.project, "--out", out]);
    assert.equal(checked.status, 2, checked.stderr);
    assert.equal(parseLine(checked.stdout).current, false);
    assert.deepEqual(readFileSync(out), before);
  }
});

test("symbolic links, non-files, and .pm outputs are rejected with UNSAFE_PATH", (t) => {
  const fixture = richProject(t);
  const cases = [];

  const directoryTarget = join(fixture.root, "directory-target");
  mkdirSync(directoryTarget);
  cases.push(directoryTarget);
  cases.push(join(fixture.project, ".pm", "snapshot.md"));

  if (process.platform !== "win32") {
    const realParent = join(fixture.root, "real-parent");
    mkdirSync(realParent);
    const linkedParent = join(fixture.root, "linked-parent");
    symlinkSync(realParent, linkedParent, "dir");
    cases.push(join(linkedParent, "PROGRESS.md"));

    const realFile = join(fixture.root, "real-file.md");
    writeFileSync(realFile, "human\n");
    const linkedFile = join(fixture.root, "linked-file.md");
    symlinkSync(realFile, linkedFile, "file");
    cases.push(linkedFile);
  }

  for (const out of cases) {
    assertFailure(
      runCli(["write", "--project", fixture.project, "--out", out]),
      "UNSAFE_PATH",
    );
    assertFailure(
      runCli(["check", "--project", fixture.project, "--out", out]),
      "UNSAFE_PATH",
    );
  }
  assert.equal(
    readdirSync(fixture.root).some((name) => name.endsWith(".tmp")),
    false,
  );
});

test("empty projects render no unfinished work and an empty all-tasks table deterministically", (t) => {
  const fixture = temporaryProject(t, "pm-progress-empty-");
  setRevisionTime(fixture.project, 1, "2025-01-02T03:04:05.000Z");
  const first = generatedSnapshot(fixture.project).markdown;
  const second = generatedSnapshot(fixture.project).markdown;
  assert.equal(first, second);
  assert.match(first, /## 未完成\n\n无\n\n## 全部任务/u);
  assert.equal(
    first.endsWith("| 任务 | 状态 | 点数 |\n| --- | --- | ---: |\n"),
    true,
  );
  for (const label of ["计划中", "进行中", "受阻", "已完成", "已取消"]) {
    assert.match(first, new RegExp(`\\| 节点状态 \\| ${label} \\|  \\|  \\|  \\| 0 \\|`, "u"));
  }
});

test("three incoherent reads fail with BUSY", () => {
  let attempts = 0;
  const root = {
    id: "ROOT",
    title: "Root",
    state: "planned",
    effectivePoints: null,
    children: [],
  };
  const store = {
    snapshot() {
      attempts += 1;
      return { project: { revision: attempts }, nodes: [root] };
    },
    history({ after }) {
      return [
        {
          revision: after + 1,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ];
    },
    progress() {
      return { revision: 1000, status: "missing_weights" };
    },
    info() {
      throw new Error("info must not be reached after a mismatched root read");
    },
  };
  assert.throws(
    () => readProgressSnapshot(store),
    (error) => error?.code === "BUSY",
  );
  assert.equal(attempts, 3);
});

test("help is database-free and argument errors use one JSON line", (t) => {
  const absent = join(temporaryDirectory(t, "pm-progress-absent-"), "missing");
  for (const args of [["--help"], ["write", "--help"], ["check", "--help"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = parseLine(result.stdout);
    assert.deepEqual(Object.keys(payload), ["usage", "commands"]);
    assert.deepEqual(Object.keys(payload.commands), ["write", "check", "show"]);
  }
  assert.equal(existsSync(absent), false);

  for (const args of [
    [],
    ["unknown"],
    ["write"],
    ["write", "--project"],
    ["write", "--project", absent, "--project", absent],
    ["check", "--project", absent, "--unknown", "x"],
    ["check", "--project", absent, "extra"],
  ]) {
    assertFailure(runCli(args), "INVALID_ARGUMENT");
  }
});
