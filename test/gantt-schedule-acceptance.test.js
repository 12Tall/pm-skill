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
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";
import { validateBatch, validateProject } from "../src/project-validation.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const projectCliPath = fileURLToPath(new URL("../src/project-cli.js", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

function temporaryDirectory(t, prefix = "pm-gantt-schedule-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function temporaryProject(t, prefix) {
  const parent = temporaryDirectory(t, prefix);
  const project = join(parent, "project");
  mkdirSync(project);
  return project;
}

function validatedProject(value) {
  validateProject(value);
  return value;
}

function validatedBatch(value) {
  validateBatch(value);
  return value;
}

function batch(expectedRevision, changes) {
  return validatedBatch({
    expectedRevision,
    actor: "gantt-schedule-acceptance-tester",
    reason: "exercise the published T-036 schedule contract",
    changes,
  });
}

function task(id, title, overrides = {}) {
  return {
    op: "node.add",
    id,
    title,
    acceptance: `Synthetic acceptance for ${id}`,
    evidence: `Synthetic evidence for ${id}`,
    ...overrides,
  };
}

function state(id, value) {
  return { op: "node.update", id, patch: { state: value } };
}

function userInput(id, text = `Synthetic confirmation ${id}`) {
  return {
    op: "input.add",
    id,
    kind: "user",
    text,
    source: "synthetic Gantt schedule fixture",
  };
}

function proposal(id, nodeId, points) {
  return {
    op: "workload.propose",
    id,
    nodeId,
    points,
    rationale: `Synthetic estimate for ${nodeId}`,
  };
}

function confirmation(id, inputId) {
  return { op: "workload.confirm", id, inputId };
}

function setRevisionTime(project, revision, createdAt) {
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_history SET created_at = ? WHERE revision = ?").run(
      createdAt,
      revision,
    );
    if (revision === 1) {
      db.prepare(
        "UPDATE pm_project_meta SET created_at = ?, updated_at = ? WHERE id = 1",
      ).run(createdAt, createdAt);
    } else {
      db.prepare("UPDATE pm_project_meta SET updated_at = ? WHERE id = 1").run(
        createdAt,
      );
    }
  } finally {
    db.close();
  }
}

function initializeProject(
  t,
  {
    prefix = "pm-gantt-schedule-project-",
    name = "Synthetic Gantt project",
    objective = "Verify automatic schedule dates",
    createdAt,
  },
) {
  const project = temporaryProject(t, prefix);
  ProjectStore.initialize(project, validatedProject({ name, objective }));
  setRevisionTime(project, 1, createdAt);
  return project;
}

function applyAt(project, createdAt, changes) {
  const store = new ProjectStore(project);
  let result;
  try {
    result = store.apply(batch(store.info().revision, changes));
  } finally {
    store.close();
  }
  setRevisionTime(project, result.revision, createdAt);
  return result.revision;
}

function confirmWeights(project, createdAt, inputId, estimates) {
  const changes = [userInput(inputId)];
  for (const { id, nodeId, points } of estimates) {
    changes.push(proposal(id, nodeId, points), confirmation(id, inputId));
  }
  return applyAt(project, createdAt, changes);
}

function frozenClockModule(t, generatedAt) {
  const directory = temporaryDirectory(t, "pm-gantt-frozen-clock-");
  const path = join(directory, "freeze-date.mjs");
  writeFileSync(
    path,
    `const NativeDate = globalThis.Date;\nconst frozen = ${JSON.stringify(generatedAt)};\nclass FrozenDate extends NativeDate {\n  constructor(...args) {\n    if (args.length === 0) super(frozen);\n    else super(...args);\n  }\n  static now() { return NativeDate.parse(frozen); }\n}\nglobalThis.Date = FrozenDate;\n`,
  );
  return path;
}

function runProgram(path, args, options = {}) {
  const nodeArgs = [];
  if (options.clock) nodeArgs.push("--import", pathToFileURL(options.clock).href);
  nodeArgs.push(path, ...args);
  return spawnSync(process.execPath, nodeArgs, {
    cwd: options.cwd ?? repositoryRoot,
    encoding: "utf8",
    timeout: options.timeout ?? 30000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function runGantt(t, project, generatedAt, args = []) {
  return runProgram(
    htmlCliPath,
    ["gantt", "--project", project, "--continuous", ...args],
    { clock: frozenClockModule(t, generatedAt) },
  );
}

function parseSingleJsonLine(text) {
  const trimmed = text.trim();
  assert.notEqual(trimmed, "");
  assert.equal(trimmed.split("\n").length, 1);
  return JSON.parse(trimmed);
}

function assertGanttSuccess(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const payload = parseSingleJsonLine(result.stdout);
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "calendar",
    "estimated",
    "gitIgnored",
    "out",
    "pointsPerDay",
    "revision",
    "tasks",
    "timeZone",
    "unscheduled",
  ]);
  assert.equal(typeof payload.out, "string");
  assert.equal(Number.isSafeInteger(payload.revision), true);
  for (const name of ["tasks", "estimated", "unscheduled", "bytes"]) {
    assert.equal(Number.isSafeInteger(payload[name]), true, `${name} must be an integer`);
    assert.ok(payload[name] >= 0, `${name} must be non-negative`);
  }
  assert.ok(
    payload.pointsPerDay === null ||
      (typeof payload.pointsPerDay === "number" && payload.pointsPerDay >= 0),
  );
  assert.ok(
    payload.gitIgnored === null || typeof payload.gitIgnored === "boolean",
  );
  return payload;
}

function decodeHtml(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39|#x[0-9a-f]+|#[0-9]+);/giu,
    (match, entity) => {
      const normalized = entity.toLowerCase();
      if (normalized === "amp") return "&";
      if (normalized === "lt") return "<";
      if (normalized === "gt") return ">";
      if (normalized === "quot") return '"';
      if (normalized === "#39") return "'";
      if (normalized.startsWith("#x")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
      }
      if (normalized.startsWith("#")) {
        return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
      }
      return match;
    },
  );
}

function withoutJavascript(html) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ");
}

function visibleText(html) {
  return decodeHtml(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
      .replace(/<!--[\s\S]*?-->/gu, " ")
      .replace(/<[^>]+>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  );
}

function pageFrom(result) {
  const payload = assertGanttSuccess(result);
  assert.equal(existsSync(payload.out), true);
  const html = readFileSync(payload.out, "utf8");
  assert.equal(payload.bytes, Buffer.byteLength(html, "utf8"));
  return { payload, html, text: visibleText(html) };
}

function taskListEnd(text, titles) {
  let afterLastTitle = 0;
  for (const title of titles) {
    const offset = text.indexOf(title);
    assert.ok(offset >= 0, `missing task title ${title}`);
    afterLastTitle = Math.max(afterLastTitle, offset + title.length);
  }
  const summaries = [
    ...text.slice(afterLastTitle).matchAll(
      /未排期(?:任务|汇总)?(?=[\s\S]{0,160}(?:受阻|阻塞)\s*\d)(?=[\s\S]{0,160}无法估算\s*\d)/gu,
    ),
  ];
  const summary = summaries.at(-1);
  assert.ok(summary, "missing unscheduled summary after the task list");
  return afterLastTitle + summary.index;
}

function taskSection(text, title, titles) {
  const start = text.indexOf(title);
  assert.ok(start >= 0, `missing task title ${title}`);
  let end = taskListEnd(text, titles);
  for (const candidate of titles) {
    if (candidate === title) continue;
    const offset = text.indexOf(candidate, start + title.length);
    if (offset >= 0 && offset < end) end = offset;
  }
  assert.ok(end > start, `task section for ${title} ends before it starts`);
  return text.slice(start, end);
}

function dateSpellings(isoDate) {
  const [year, month, day] = isoDate.slice(0, 10).split("-");
  const numericMonth = String(Number(month));
  const numericDay = String(Number(day));
  return [
    `${year}-${month}-${day}`,
    `${month}-${day}`,
    `${numericMonth}-${numericDay}`,
    `${year}/${month}/${day}`,
    `${month}/${day}`,
    `${numericMonth}/${numericDay}`,
    `${year}年${numericMonth}月${numericDay}日`,
  ];
}

function assertDate(section, isoDate, message = `missing UTC date ${isoDate}`) {
  // Equal start/end values may intentionally share one visible date.
  assert.ok(
    dateSpellings(isoDate).some((spelling) => section.includes(spelling)),
    `${message}: ${section}`,
  );
}

function assertNoDate(section, isoDate, message = `unexpected UTC date ${isoDate}`) {
  assert.equal(
    dateSpellings(isoDate).some((spelling) => section.includes(spelling)),
    false,
    `${message}: ${section}`,
  );
}

function assertFormulaExplanation(text) {
  const completedPoints = [
    ...text.matchAll(
      /(?:已?完成(?:叶子|任务)?(?:的)?(?:有效)?点数|(?:有效)?点数[^。；;]{0,12}已?完成)/gu,
    ),
  ];
  const found = completedPoints.some((match) => {
    const start = Math.max(0, match.index - 160);
    const end = Math.min(text.length, match.index + match[0].length + 160);
    const nearby = text.slice(start, end);
    return /(?:建档|创建|项目年龄)/u.test(nearby) &&
      /(?:生成|天数|天龄)/u.test(nearby);
  });
  assert.ok(found, "missing automatic-velocity formula explanation");
}

function closeTo(actual, expected, epsilon = 1e-12) {
  assert.equal(typeof actual, "number");
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);
}

function readProgress(project, rootId = null) {
  const args = ["progress", "--project", project];
  if (rootId !== null) args.push("--root", rootId);
  const result = runProgram(projectCliPath, args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return parseSingleJsonLine(result.stdout);
}

function assertProgressText(text, progress) {
  if (progress.status === "ready") {
    const completed = String(progress.completedPoints);
    const total = String(progress.totalPoints);
    assert.match(
      text,
      new RegExp(`${completed}\\s*(?:点)?\\s*[/／]\\s*${total}\\s*点`, "u"),
    );
    const percentages = [...text.matchAll(/(\d+(?:\.\d+)?)\s*%/gu)].map(
      (match) => Number(match[1]),
    );
    assert.ok(
      percentages.includes(progress.percentage),
      `page percentages ${percentages.join(", ")} do not include ${progress.percentage}`,
    );
    return;
  }
  assert.doesNotMatch(text, /\b\d+(?:\.\d+)?\s*%/u);
  if (progress.status === "missing_weights") {
    assert.match(
      text,
      new RegExp(
        `完整进度暂不可计算[：:]?\\s*${progress.missingWeightIds.length}\\s*个叶子缺少确认点数`,
        "u",
      ),
    );
    return;
  }
  if (progress.status === "empty") {
    assert.match(text, /当前范围没有纳入的叶子/u);
    return;
  }
  assert.equal(progress.status, "scope_conflict");
  assert.match(text, /范围存在冲突/u);
  for (const id of progress.scopeConflictIds) assert.ok(text.includes(id));
}

test("published Gantt modules expose the contracted schedule and renderer functions", async () => {
  const [scheduleModule, viewModule] = await Promise.all([
    import("../src/gantt-schedule.js"),
    import("../src/gantt-view.js"),
  ]);
  assert.equal(typeof scheduleModule.buildSchedule, "function");
  assert.equal(typeof viewModule.renderGanttHtml, "function");
});

test("actual dates use the latest completed cycle, blocked intervals do not reset its start, reopened cycles supersede older cycles, and done-without-start stays explicit", (t) => {
  const generatedAt = "2025-01-20T00:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-actual-history-",
    createdAt: "2025-01-01T00:00:00.000Z",
  });
  applyAt(project, "2025-01-01T01:00:00.000Z", [
    task("ACTUAL-ROOT", "Actual history parent"),
    task("ACTUAL-REOPENED", "Reopened several-cycle task", {
      parentId: "ACTUAL-ROOT",
    }),
    task("ACTUAL-NOSTART", "Done without a start task", {
      parentId: "ACTUAL-ROOT",
    }),
  ]);
  confirmWeights(project, "2025-01-01T02:00:00.000Z", "U-ACTUAL-WEIGHTS", [
    { id: "W-ACTUAL-REOPENED", nodeId: "ACTUAL-REOPENED", points: 3 },
    { id: "W-ACTUAL-NOSTART", nodeId: "ACTUAL-NOSTART", points: 2 },
  ]);

  applyAt(project, "2025-01-02T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-03T00:00:00.000Z", [state("ACTUAL-REOPENED", "blocked")]);
  applyAt(project, "2025-01-04T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-05T00:00:00.000Z", [state("ACTUAL-REOPENED", "done")]);
  applyAt(project, "2025-01-06T00:00:00.000Z", [state("ACTUAL-REOPENED", "planned")]);
  applyAt(project, "2025-01-07T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-08T00:00:00.000Z", [state("ACTUAL-REOPENED", "blocked")]);
  applyAt(project, "2025-01-09T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-10T00:00:00.000Z", [state("ACTUAL-REOPENED", "planned")]);
  applyAt(project, "2025-01-11T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-12T00:00:00.000Z", [state("ACTUAL-REOPENED", "blocked")]);
  applyAt(project, "2025-01-13T00:00:00.000Z", [state("ACTUAL-REOPENED", "in_progress")]);
  applyAt(project, "2025-01-14T00:00:00.000Z", [state("ACTUAL-REOPENED", "done")]);
  applyAt(project, "2025-01-15T00:00:00.000Z", [state("ACTUAL-NOSTART", "done")]);

  const output = join(temporaryDirectory(t, "pm-gantt-actual-output-"), "gantt.html");
  const { payload, text } = pageFrom(
    runGantt(t, project, generatedAt, ["--out", output]),
  );
  closeTo(payload.pointsPerDay, 5 / 19);

  const titles = [
    "Actual history parent",
    "Done without a start task",
    "Reopened several-cycle task",
  ];
  const reopened = taskSection(text, "Reopened several-cycle task", titles);
  assertDate(reopened, "2025-01-11T00:00:00.000Z");
  assertDate(reopened, "2025-01-14T00:00:00.000Z");
  assert.match(reopened, /实际/u);
  assert.doesNotMatch(reopened, /估算/u);
  assertNoDate(reopened, "2025-01-02T00:00:00.000Z", "older cycle leaked into the latest cycle");
  assertNoDate(reopened, "2025-01-07T00:00:00.000Z", "a completed earlier cycle replaced the latest cycle");
  assertNoDate(reopened, "2025-01-13T00:00:00.000Z", "blocked then in-progress incorrectly reset the cycle start");

  const noStart = taskSection(text, "Done without a start task", titles);
  assertDate(noStart, "2025-01-15T00:00:00.000Z");
  assert.match(noStart, /(?:未知|只知完成时间)/u);
  assert.match(noStart, /实际/u);
  assert.doesNotMatch(noStart, /估算/u);
  assert.match(text, /登记时间[^。；;]{0,30}可能晚于实际工作/u);
});

test("automatic velocity is completed points divided by project age and future work is serial: all in-progress first, then planned preorder, with full in-progress points remaining", (t) => {
  const generatedAt = "2025-02-11T00:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-auto-velocity-",
    createdAt: "2025-02-01T00:00:00.000Z",
  });
  const titles = [
    "A planned preorder task",
    "B completed velocity task",
    "C in-progress priority task",
    "D planned after an ended cycle",
    "E final planned task",
  ];
  applyAt(project, "2025-02-01T01:00:00.000Z", [
    task("A-PLANNED", titles[0]),
    task("B-DONE", titles[1]),
    task("C-INPROGRESS", titles[2]),
    task("D-PLANNED", titles[3]),
    task("E-PLANNED", titles[4]),
  ]);
  confirmWeights(project, "2025-02-01T02:00:00.000Z", "U-AUTO-WEIGHTS", [
    { id: "W-A-PLANNED", nodeId: "A-PLANNED", points: 2 },
    { id: "W-B-DONE", nodeId: "B-DONE", points: 5 },
    { id: "W-C-INPROGRESS", nodeId: "C-INPROGRESS", points: 1 },
    { id: "W-D-PLANNED", nodeId: "D-PLANNED", points: 3 },
    { id: "W-E-PLANNED", nodeId: "E-PLANNED", points: 1 },
  ]);
  applyAt(project, "2025-02-02T00:00:00.000Z", [state("B-DONE", "in_progress")]);
  applyAt(project, "2025-02-03T00:00:00.000Z", [state("B-DONE", "done")]);
  applyAt(project, "2025-02-04T00:00:00.000Z", [state("D-PLANNED", "in_progress")]);
  applyAt(project, "2025-02-04T12:00:00.000Z", [state("D-PLANNED", "blocked")]);
  applyAt(project, "2025-02-05T00:00:00.000Z", [state("D-PLANNED", "planned")]);
  applyAt(project, "2025-02-09T00:00:00.000Z", [state("C-INPROGRESS", "in_progress")]);
  applyAt(project, "2025-02-10T00:00:00.000Z", [state("C-INPROGRESS", "blocked")]);
  applyAt(project, "2025-02-10T12:00:00.000Z", [state("C-INPROGRESS", "in_progress")]);

  const output = join(temporaryDirectory(t, "pm-gantt-auto-output-"), "gantt.html");
  const { payload, html, text } = pageFrom(
    runGantt(t, project, generatedAt, ["--out", output]),
  );
  assert.equal(payload.tasks, 5);
  assert.equal(payload.estimated, 4);
  assert.equal(payload.unscheduled, 0);
  assert.equal(payload.pointsPerDay, 0.5);

  const completed = taskSection(text, titles[1], titles);
  assertDate(completed, "2025-02-02T00:00:00.000Z");
  assertDate(completed, "2025-02-03T00:00:00.000Z");
  assert.match(completed, /实际/u);

  const active = taskSection(text, titles[2], titles);
  assertDate(active, "2025-02-09T00:00:00.000Z");
  assertDate(active, "2025-02-13T00:00:00.000Z");
  assert.match(active, /实际/u);
  assert.match(active, /估算/u);

  const firstPlanned = taskSection(text, titles[0], titles);
  assertDate(firstPlanned, "2025-02-13T00:00:00.000Z");
  assertDate(firstPlanned, "2025-02-17T00:00:00.000Z");
  assert.match(firstPlanned, /估算/u);
  assert.doesNotMatch(firstPlanned, /实际/u);

  const secondPlanned = taskSection(text, titles[3], titles);
  assertDate(secondPlanned, "2025-02-17T00:00:00.000Z");
  assertDate(secondPlanned, "2025-02-23T00:00:00.000Z");
  assertNoDate(secondPlanned, "2025-02-04T00:00:00.000Z", "an ended cycle supplied a planned start");

  const finalPlanned = taskSection(text, titles[4], titles);
  assertDate(finalPlanned, "2025-02-23T00:00:00.000Z");
  assertDate(finalPlanned, "2025-02-25T00:00:00.000Z");

  assert.match(text, /速度[\s\S]{0,50}0\.5\s*点\s*[/／]\s*天[\s\S]{0,30}自动/u);
  assertFormulaExplanation(text);
  assert.match(text, /串行估算[^。；;]{0,80}未考虑[^。；;]{0,80}依赖[^。；;]{0,80}并行[^。；;]{0,80}休息日/u);
  assert.match(text, /预计(?:全部)?完成/u);
  assertDate(text, "2025-02-25T00:00:00.000Z", "missing hand-computed overall completion");
  assert.match(text, /(?:不含|未排期)[\s\S]{0,80}0/u);

  const noScriptText = visibleText(withoutJavascript(html));
  for (const title of titles) assert.ok(noScriptText.includes(title));
  for (const date of ["2025-02-02", "2025-02-03", "2025-02-09", "2025-02-13", "2025-02-17", "2025-02-23", "2025-02-25"]) {
    assertDate(noScriptText, `${date}T00:00:00.000Z`);
  }
  assert.match(noScriptText, /实际/u);
  assert.match(noScriptText, /估算/u);
  assert.match(noScriptText, /串行估算/u);
});

test("--points-per-day overrides zero automatic velocity, labels the source as specified, preserves serial order, and shows times for sub-day tasks", (t) => {
  const generatedAt = "2025-03-02T12:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-short-override-",
    createdAt: "2025-03-01T00:00:00.000Z",
  });
  const titles = ["One-hour short task", "Two-hour short task"];
  applyAt(project, "2025-03-01T01:00:00.000Z", [
    task("SHORT-A", titles[0]),
    task("SHORT-B", titles[1]),
  ]);
  confirmWeights(project, "2025-03-01T02:00:00.000Z", "U-SHORT-WEIGHTS", [
    { id: "W-SHORT-A", nodeId: "SHORT-A", points: 1 },
    { id: "W-SHORT-B", nodeId: "SHORT-B", points: 2 },
  ]);

  const output = join(temporaryDirectory(t, "pm-gantt-short-output-"), "gantt.html");
  const { payload, text } = pageFrom(
    runGantt(t, project, generatedAt, [
      "--points-per-day",
      "24",
      "--out",
      output,
    ]),
  );
  assert.equal(payload.pointsPerDay, 24);
  assert.equal(payload.estimated, 2);
  assert.equal(payload.unscheduled, 0);

  const first = taskSection(text, titles[0], titles);
  assertDate(first, "2025-03-02T12:00:00.000Z");
  assert.match(first, /12:00/u);
  assert.match(first, /13:00/u);
  assert.match(first, /估算/u);

  const second = taskSection(text, titles[1], titles);
  assertDate(second, "2025-03-02T13:00:00.000Z");
  assert.match(second, /13:00/u);
  assert.match(second, /15:00/u);
  assert.match(second, /估算/u);

  assert.match(text, /24(?:\.0+)?\s*点\s*[/／]\s*天/u);
  assert.match(text, /(?:指定|覆盖)/u);
  assert.match(text, /预计(?:全部)?完成/u);
  assert.match(text, /15:00/u);
});

test("blocked and cancelled leaves are separately unscheduled, while a planned leaf with missing points is explicitly impossible to estimate even when automatic velocity exists", (t) => {
  const generatedAt = "2025-04-11T00:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-unscheduled-",
    createdAt: "2025-04-01T00:00:00.000Z",
  });
  const titles = [
    "Completed velocity source",
    "Planned task missing points",
    "Blocked unscheduled task",
    "Cancelled unscheduled task",
  ];
  applyAt(project, "2025-04-01T01:00:00.000Z", [
    task("UNSCHEDULED-DONE", titles[0]),
    task("UNSCHEDULED-MISSING", titles[1]),
    task("UNSCHEDULED-BLOCKED", titles[2]),
    task("UNSCHEDULED-CANCELLED", titles[3]),
  ]);
  confirmWeights(project, "2025-04-01T02:00:00.000Z", "U-UNSCHEDULED-WEIGHTS", [
    { id: "W-UNSCHEDULED-DONE", nodeId: "UNSCHEDULED-DONE", points: 5 },
    { id: "W-UNSCHEDULED-BLOCKED", nodeId: "UNSCHEDULED-BLOCKED", points: 2 },
    { id: "W-UNSCHEDULED-CANCELLED", nodeId: "UNSCHEDULED-CANCELLED", points: 3 },
  ]);
  applyAt(project, "2025-04-02T00:00:00.000Z", [state("UNSCHEDULED-DONE", "in_progress")]);
  applyAt(project, "2025-04-03T00:00:00.000Z", [state("UNSCHEDULED-DONE", "done")]);
  applyAt(project, "2025-04-04T00:00:00.000Z", [state("UNSCHEDULED-BLOCKED", "blocked")]);
  applyAt(project, "2025-04-05T00:00:00.000Z", [state("UNSCHEDULED-CANCELLED", "cancelled")]);

  const output = join(temporaryDirectory(t, "pm-gantt-unscheduled-output-"), "gantt.html");
  const { payload, text } = pageFrom(
    runGantt(t, project, generatedAt, ["--out", output]),
  );
  assert.equal(payload.pointsPerDay, 0.5);
  assert.equal(payload.tasks, 4);
  assert.equal(payload.estimated, 0);
  assert.equal(payload.unscheduled, 3);

  const missing = taskSection(text, titles[1], titles);
  assert.match(missing, /无法估算/u);
  assert.doesNotMatch(missing, /(?:开始|结束)[\s：:]*2025/u);

  const blocked = taskSection(text, titles[2], titles);
  assert.match(blocked, /(?:受阻|blocked)/iu);
  assert.match(blocked, /未排期/u);

  const cancelled = taskSection(text, titles[3], titles);
  assert.match(cancelled, /(?:已取消|cancelled)/iu);
  assert.match(cancelled, /未排期/u);

  assert.match(text, /未排期/u);
  assert.match(text, /受阻[\s\S]{0,40}1/u);
  assert.match(text, /无法估算[\s\S]{0,40}1/u);
  assert.match(
    text,
    /(?:预计(?:全部)?完成[\s\S]{0,200}(?:不含|未排期)[\s\S]{0,50}3|(?:不含|未排期)[\s\S]{0,50}3[\s\S]{0,200}预计(?:全部)?完成)/u,
  );
});

test("no completed leaves produce zero velocity, while completed leaves without valid points produce null; both omit estimates and the page distinguishes them", (t) => {
  const generatedAt = "2025-05-11T00:00:00.000Z";
  const weighted = initializeProject(t, {
    prefix: "pm-gantt-zero-velocity-",
    createdAt: "2025-05-01T00:00:00.000Z",
  });
  const weightedTitle = "Weighted work with no completed velocity";
  applyAt(weighted, "2025-05-01T01:00:00.000Z", [
    task("ZERO-PLANNED", weightedTitle),
  ]);
  confirmWeights(weighted, "2025-05-01T02:00:00.000Z", "U-ZERO-WEIGHTS", [
    { id: "W-ZERO-PLANNED", nodeId: "ZERO-PLANNED", points: 2 },
  ]);

  const directory = temporaryDirectory(t, "pm-gantt-zero-output-");
  const weightedPage = pageFrom(
    runGantt(t, weighted, generatedAt, [
      "--out",
      join(directory, "zero.html"),
    ]),
  );
  assert.equal(weightedPage.payload.pointsPerDay, 0);
  assert.equal(weightedPage.payload.tasks, 1);
  assert.equal(weightedPage.payload.estimated, 0);
  assert.equal(weightedPage.payload.unscheduled, 1);
  const weightedSection = taskSection(
    weightedPage.text,
    weightedTitle,
    [weightedTitle],
  );
  assert.match(weightedSection, /无法估算/u);
  assertNoDate(weightedSection, generatedAt);
  assertNoDate(weightedSection, "2025-05-13T00:00:00.000Z");
  assert.match(
    weightedPage.text,
    /速度[\s\S]{0,30}0(?:\.0+)?\s*点\s*[/／]\s*天[\s\S]{0,30}自动/u,
  );
  assert.doesNotMatch(
    weightedPage.text,
    /速度[\s\S]{0,20}1(?:\.0+)?\s*点\s*[/／]\s*天/u,
  );

  const unavailable = initializeProject(t, {
    prefix: "pm-gantt-no-valid-completed-points-",
    createdAt: "2025-05-01T00:00:00.000Z",
  });
  const unavailableTitles = [
    "Completed work without valid points",
    "Planned work with valid points but unavailable velocity",
  ];
  applyAt(unavailable, "2025-05-01T01:00:00.000Z", [
    task("NULL-DONE", unavailableTitles[0]),
    task("NULL-PLANNED", unavailableTitles[1]),
  ]);
  confirmWeights(unavailable, "2025-05-01T02:00:00.000Z", "U-NULL-WEIGHTS", [
    { id: "W-NULL-PLANNED", nodeId: "NULL-PLANNED", points: 2 },
  ]);
  applyAt(unavailable, "2025-05-02T00:00:00.000Z", [
    state("NULL-DONE", "in_progress"),
  ]);
  applyAt(unavailable, "2025-05-03T00:00:00.000Z", [
    state("NULL-DONE", "done"),
  ]);

  const unavailablePage = pageFrom(
    runGantt(t, unavailable, generatedAt, [
      "--out",
      join(directory, "unavailable.html"),
    ]),
  );
  assert.equal(unavailablePage.payload.pointsPerDay, null);
  assert.equal(unavailablePage.payload.tasks, 2);
  assert.equal(unavailablePage.payload.estimated, 0);
  assert.equal(unavailablePage.payload.unscheduled, 1);
  const unavailableSection = taskSection(
    unavailablePage.text,
    unavailableTitles[1],
    unavailableTitles,
  );
  assert.match(unavailableSection, /无法估算/u);
  assertNoDate(unavailableSection, generatedAt);
  assertNoDate(unavailableSection, "2025-05-13T00:00:00.000Z");
  assert.doesNotMatch(
    unavailablePage.text,
    /速度[\s\S]{0,30}0(?:\.0+)?\s*点\s*[/／]\s*天/u,
  );
  assert.match(
    unavailablePage.text,
    /(?:速度[\s\S]{0,80}(?:无法|不可|未知|缺少|没有|未(?:提供|得出|计算)|—|N\/A)|(?:无法|不可|未知|缺少|没有|未(?:提供|得出|计算)|—|N\/A)[\s\S]{0,80}速度)/iu,
  );
});

test("parent ranges use the earliest dated leaf start and latest dated leaf end, become estimated if any descendant is estimated, and count unscheduled descendants", (t) => {
  const generatedAt = "2025-06-11T00:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-parent-ranges-",
    createdAt: "2025-06-01T00:00:00.000Z",
  });
  const titles = [
    "Mixed parent range",
    "Mixed actual child",
    "Mixed blocked child",
    "Mixed estimated child",
    "Actual-only parent range",
    "Actual-only completed child",
  ];
  applyAt(project, "2025-06-01T01:00:00.000Z", [
    task("P-MIXED", titles[0]),
    task("P-ACTUAL", titles[1], { parentId: "P-MIXED" }),
    task("P-BLOCKED", titles[2], { parentId: "P-MIXED" }),
    task("P-PLANNED", titles[3], { parentId: "P-MIXED" }),
    task("Q-ACTUAL", titles[4]),
    task("Q-DONE", titles[5], { parentId: "Q-ACTUAL" }),
  ]);
  confirmWeights(project, "2025-06-01T02:00:00.000Z", "U-PARENT-WEIGHTS", [
    { id: "W-P-ACTUAL", nodeId: "P-ACTUAL", points: 2 },
    { id: "W-P-BLOCKED", nodeId: "P-BLOCKED", points: 1 },
    { id: "W-P-PLANNED", nodeId: "P-PLANNED", points: 1 },
    { id: "W-Q-DONE", nodeId: "Q-DONE", points: 3 },
  ]);
  applyAt(project, "2025-06-02T00:00:00.000Z", [state("P-ACTUAL", "in_progress")]);
  applyAt(project, "2025-06-04T00:00:00.000Z", [state("P-ACTUAL", "done")]);
  applyAt(project, "2025-06-05T00:00:00.000Z", [state("Q-DONE", "in_progress")]);
  applyAt(project, "2025-06-06T00:00:00.000Z", [state("Q-DONE", "done")]);
  applyAt(project, "2025-06-07T00:00:00.000Z", [state("P-BLOCKED", "blocked")]);

  const output = join(temporaryDirectory(t, "pm-gantt-parent-output-"), "gantt.html");
  const { payload, text } = pageFrom(
    runGantt(t, project, generatedAt, ["--out", output]),
  );
  assert.equal(payload.pointsPerDay, 0.5);

  const mixed = taskSection(text, titles[0], titles);
  assertDate(mixed, "2025-06-02T00:00:00.000Z");
  assertDate(mixed, "2025-06-13T00:00:00.000Z");
  assert.match(mixed, /估算/u);
  assert.match(mixed, /未排期[^\d]{0,20}1|1[^\d]{0,20}未排期/u);

  const actualOnly = taskSection(text, titles[4], titles);
  assertDate(actualOnly, "2025-06-05T00:00:00.000Z");
  assertDate(actualOnly, "2025-06-06T00:00:00.000Z");
  assert.match(actualOnly, /实际/u);
  assert.doesNotMatch(actualOnly, /估算/u);
});

test("--root keeps whole-project velocity and serial dates unchanged while excluding tasks outside the selected subtree", (t) => {
  const generatedAt = "2025-07-11T00:00:00.000Z";
  const project = initializeProject(t, {
    prefix: "pm-gantt-root-dates-",
    createdAt: "2025-07-01T00:00:00.000Z",
  });
  const titles = [
    "Whole-project completed velocity",
    "Outside planned task before subtree",
    "Selected subtree parent",
    "Selected subtree planned task",
  ];
  applyAt(project, "2025-07-01T01:00:00.000Z", [
    task("A-DONE", titles[0]),
    task("B-OUTSIDE", titles[1]),
    task("C-SELECTED", titles[2]),
    task("C-SELECTED-LEAF", titles[3], { parentId: "C-SELECTED" }),
  ]);
  confirmWeights(project, "2025-07-01T02:00:00.000Z", "U-ROOT-WEIGHTS", [
    { id: "W-A-DONE", nodeId: "A-DONE", points: 5 },
    { id: "W-B-OUTSIDE", nodeId: "B-OUTSIDE", points: 1 },
    { id: "W-C-SELECTED-LEAF", nodeId: "C-SELECTED-LEAF", points: 2 },
  ]);
  applyAt(project, "2025-07-02T00:00:00.000Z", [state("A-DONE", "in_progress")]);
  applyAt(project, "2025-07-03T00:00:00.000Z", [state("A-DONE", "done")]);

  const directory = temporaryDirectory(t, "pm-gantt-root-output-");
  const full = pageFrom(
    runGantt(t, project, generatedAt, ["--out", join(directory, "full.html")]),
  );
  const branch = pageFrom(
    runGantt(t, project, generatedAt, [
      "--root",
      "C-SELECTED",
      "--out",
      join(directory, "branch.html"),
    ]),
  );
  assert.equal(full.payload.pointsPerDay, 0.5);
  assert.equal(branch.payload.pointsPerDay, 0.5);
  assert.equal(full.payload.tasks, 3);
  assert.equal(full.payload.estimated, 2);
  assert.equal(full.payload.unscheduled, 0);
  assert.equal(branch.payload.tasks, 1);
  assert.equal(branch.payload.estimated, 1);
  assert.equal(branch.payload.unscheduled, 0);

  const fullLeaf = taskSection(full.text, titles[3], titles);
  const branchLeaf = taskSection(branch.text, titles[3], titles.slice(2));
  for (const date of ["2025-07-13T00:00:00.000Z", "2025-07-17T00:00:00.000Z"]) {
    assertDate(fullLeaf, date);
    assertDate(branchLeaf, date);
  }
  assertNoDate(branchLeaf, "2025-07-11T00:00:00.000Z", "subtree scheduling restarted at generation time");
  assert.equal(branch.text.includes(titles[0]), false);
  assert.equal(branch.text.includes(titles[1]), false);
  assert.ok(branch.text.includes(titles[2]));
  assert.ok(branch.text.includes(titles[3]));
});

test("Gantt progress text agrees with the progress command for ready, missing_weights, empty, and scope_conflict projects", (t) => {
  const generatedAt = "2025-08-11T00:00:00.000Z";
  const fixtures = [];

  const ready = initializeProject(t, {
    prefix: "pm-gantt-progress-ready-",
    createdAt: "2025-08-01T00:00:00.000Z",
  });
  applyAt(ready, "2025-08-01T01:00:00.000Z", [
    task("READY-DONE", "Ready completed leaf"),
    task("READY-PLANNED", "Ready planned leaf"),
  ]);
  confirmWeights(ready, "2025-08-01T02:00:00.000Z", "U-READY-WEIGHTS", [
    { id: "W-READY-DONE", nodeId: "READY-DONE", points: 2 },
    { id: "W-READY-PLANNED", nodeId: "READY-PLANNED", points: 3 },
  ]);
  applyAt(ready, "2025-08-02T00:00:00.000Z", [state("READY-DONE", "in_progress")]);
  applyAt(ready, "2025-08-03T00:00:00.000Z", [state("READY-DONE", "done")]);
  fixtures.push(["ready", ready]);

  const missing = initializeProject(t, {
    prefix: "pm-gantt-progress-missing-",
    createdAt: "2025-08-01T00:00:00.000Z",
  });
  applyAt(missing, "2025-08-01T01:00:00.000Z", [
    task("MISSING-DONE", "Missing-weight completed leaf"),
    task("MISSING-PLANNED", "Missing-weight planned leaf"),
  ]);
  confirmWeights(missing, "2025-08-01T02:00:00.000Z", "U-MISSING-WEIGHTS", [
    { id: "W-MISSING-DONE", nodeId: "MISSING-DONE", points: 2 },
  ]);
  applyAt(missing, "2025-08-02T00:00:00.000Z", [state("MISSING-DONE", "in_progress")]);
  applyAt(missing, "2025-08-03T00:00:00.000Z", [state("MISSING-DONE", "done")]);
  fixtures.push(["missing", missing]);

  const empty = initializeProject(t, {
    prefix: "pm-gantt-progress-empty-",
    createdAt: "2025-08-01T00:00:00.000Z",
  });
  fixtures.push(["empty", empty]);

  const conflict = initializeProject(t, {
    prefix: "pm-gantt-progress-conflict-",
    createdAt: "2025-08-01T00:00:00.000Z",
  });
  applyAt(conflict, "2025-08-01T01:00:00.000Z", [
    task("CONFLICT-PARENT", "Cancelled conflict parent"),
    task("CONFLICT-LEAF", "Active descendant of cancelled parent", {
      parentId: "CONFLICT-PARENT",
    }),
  ]);
  confirmWeights(conflict, "2025-08-01T02:00:00.000Z", "U-CONFLICT-WEIGHTS", [
    { id: "W-CONFLICT-LEAF", nodeId: "CONFLICT-LEAF", points: 2 },
  ]);
  applyAt(conflict, "2025-08-02T00:00:00.000Z", [state("CONFLICT-PARENT", "cancelled")]);
  fixtures.push(["conflict", conflict]);

  const outputDirectory = temporaryDirectory(t, "pm-gantt-progress-output-");
  for (const [label, project] of fixtures) {
    const progress = readProgress(project);
    const { text } = pageFrom(
      runGantt(t, project, generatedAt, [
        "--out",
        join(outputDirectory, `${label}.html`),
      ]),
    );
    assertProgressText(text, progress);
  }
});
