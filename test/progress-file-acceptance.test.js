import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const progressCliPath = fileURLToPath(
  new URL("../src/progress-cli.js", import.meta.url),
);
const projectCliPath = fileURLToPath(
  new URL("../src/project-cli.js", import.meta.url),
);
const treeTableCliPath = fileURLToPath(
  new URL("../src/tree-table-cli.js", import.meta.url),
);
const MARKER = "<!-- pm-skill progress v1: generated, do not edit -->";
let batchSequence = 0;

function temporaryDirectory(t, prefix = "pm-progress-file-acceptance-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() =>
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 }),
  );
  return directory;
}

function runNode(script, args, options = {}) {
  const identity = {};
  if (options.uid !== undefined) identity.uid = options.uid;
  if (options.gid !== undefined) identity.gid = options.gid;
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeout ?? 20_000,
    maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
    ...identity,
  });
}

function runProgress(args, options = {}) {
  return runNode(progressCliPath, args, options);
}

function runProject(args, options = {}) {
  return runNode(projectCliPath, args, options);
}

function runTree(args, options = {}) {
  return runNode(treeTableCliPath, args, options);
}

function exactKeys(value, expected, label) {
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    `${label}: unexpected or missing fields`,
  );
}

function parseSingleJsonLine(text, label) {
  assert.equal(typeof text, "string", `${label}: output type`);
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  const line = text.slice(0, -1);
  assert.notEqual(line, "", `${label}: empty output`);
  assert.equal(line.includes("\n"), false, `${label}: output is not one line`);
  assert.equal(line.includes("\r"), false, `${label}: CR is not allowed`);
  return JSON.parse(line);
}

function assertFinished(result, label) {
  assert.equal(result.error, undefined, `${label}: spawn error ${result.error}`);
  assert.equal(result.signal, null, `${label}: unexpected signal`);
}

function assertJsonSuccess(result, label) {
  assertFinished(result, label);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  return parseSingleJsonLine(result.stdout, `${label} stdout`);
}

function assertProjectSuccess(result, label) {
  return assertJsonSuccess(result, label);
}

function assertTreeSuccess(result, label) {
  assertFinished(result, label);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  assert.equal(result.stdout.endsWith("\n"), true, `${label}: final newline`);
  return result.stdout;
}

function assertFailure(result, code, label, status = 1) {
  assertFinished(result, label);
  assert.equal(result.status, status, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(payload.error.code, code, `${label}: error code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function assertStructuredFailure(result, label) {
  assertFinished(result, label);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout must be empty`);
  const payload = parseSingleJsonLine(result.stderr, `${label} stderr`);
  exactKeys(payload, ["error"], label);
  exactKeys(payload.error, ["code", "message"], `${label}.error`);
  assert.equal(typeof payload.error.code, "string", `${label}: code type`);
  assert.notEqual(payload.error.code.length, 0, `${label}: empty code`);
  assert.equal(typeof payload.error.message, "string", `${label}: message type`);
  assert.notEqual(payload.error.message.length, 0, `${label}: empty message`);
  return payload;
}

function assertWritePayload(payload, expected, label) {
  exactKeys(payload, ["out", "revision", "changed", "bytes"], label);
  assert.equal(resolve(expected.cwd, payload.out), expected.out, `${label}: out`);
  assert.equal(payload.revision, expected.revision, `${label}: revision`);
  assert.equal(payload.changed, expected.changed, `${label}: changed`);
  assert.equal(payload.bytes, expected.bytes, `${label}: bytes`);
}

function assertCheckPayload(result, expected, label) {
  assertFinished(result, label);
  assert.equal(result.status, expected.status, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr must be empty`);
  const payload = parseSingleJsonLine(result.stdout, `${label} stdout`);
  exactKeys(payload, ["out", "revision", "current"], label);
  assert.equal(resolve(expected.cwd, payload.out), expected.out, `${label}: out`);
  assert.equal(payload.revision, expected.revision, `${label}: revision`);
  assert.equal(payload.current, expected.current, `${label}: current`);
  return payload;
}

function createProject(t, prefix = "pm-progress-project-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "synthetic project 中文");
  mkdirSync(project);
  const result = runProject([
    "init",
    "--project",
    project,
    "--name",
    "Synthetic progress acceptance project",
    "--objective",
    "Exercise only the public T-074 progress snapshot contract",
  ]);
  assertProjectSuccess(result, "initialize synthetic project");
  return { root, project };
}

function projectInfo(project) {
  return assertProjectSuccess(
    runProject(["info", "--project", project]),
    "project info",
  );
}

function projectQuery(command, project, extra = []) {
  return assertProjectSuccess(
    runProject([command, "--project", project, ...extra]),
    `${command} query`,
  );
}

function applyChanges(project, changes, options = {}) {
  const info = projectInfo(project);
  const file = join(
    dirname(project),
    `progress-acceptance-batch-${process.pid}-${batchSequence += 1}.json`,
  );
  writeFileSync(
    file,
    `${JSON.stringify({
      expectedRevision: info.revision,
      actor: options.actor ?? "independent-progress-acceptance-tester",
      reason: options.reason ?? "exercise the frozen T-074 contract",
      changes,
    })}\n`,
  );
  try {
    return assertProjectSuccess(
      runProject(["apply", "--project", project, "--file", file]),
      "apply synthetic project changes",
    );
  } finally {
    rmSync(file, { force: true });
  }
}

function input(id, kind, text, source) {
  return { op: "input.add", id, kind, text, source };
}

function node(id, title, overrides = {}) {
  return { op: "node.add", id, title, ...overrides };
}

function propose(id, nodeId, points, rationale = `Synthetic estimate ${id}`) {
  return { op: "workload.propose", id, nodeId, points, rationale };
}

function confirm(id, inputId = "U-CONFIRM-074") {
  return { op: "workload.confirm", id, inputId };
}

function readUtf8(path) {
  const bytes = readFileSync(path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { bytes, text };
}

function tableBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (line.startsWith("|") && line.endsWith("|")) {
      current.push(line);
    } else if (current.length > 0) {
      blocks.push(`${current.join("\n")}\n`);
      current = [];
    }
  }
  if (current.length > 0) blocks.push(`${current.join("\n")}\n`);
  return blocks;
}

function tableAfterHeading(text, heading) {
  const lines = text.split("\n");
  const headingIndex = lines.indexOf(heading);
  assert.notEqual(headingIndex, -1, `missing heading ${heading}`);
  let index = headingIndex + 1;
  while (lines[index] === "") index += 1;
  assert.equal(lines[index]?.startsWith("|"), true, `${heading}: table missing`);
  const result = [];
  while (lines[index]?.startsWith("|") && lines[index]?.endsWith("|")) {
    result.push(lines[index]);
    index += 1;
  }
  return `${result.join("\n")}\n`;
}

function firstContentAfterHeading(text, heading) {
  const lines = text.split("\n");
  const headingIndex = lines.indexOf(heading);
  assert.notEqual(headingIndex, -1, `missing heading ${heading}`);
  let index = headingIndex + 1;
  while (lines[index] === "") index += 1;
  return lines[index];
}

function parseMarkdownRows(table) {
  return table
    .trimEnd()
    .split("\n")
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()))
    .filter(
      (cells) =>
        !cells.every((cell) => /^:?-{3,}:?$/u.test(cell.replaceAll(" ", ""))),
    );
}

function summaryRows(source) {
  const gapHeading = source.indexOf("## 没有百分比的原因");
  const unfinishedHeading = source.indexOf("## 未完成");
  const summaryEnd = gapHeading === -1 ? unfinishedHeading : gapHeading;
  const blocks = tableBlocks(source.slice(0, summaryEnd));
  assert.equal(blocks.length, 1, "expected exactly one summary table");
  return parseMarkdownRows(blocks[0]);
}

function rowContaining(rows, value, label) {
  const row = rows.find((candidate) => candidate.includes(value));
  assert.ok(row, `${label}: row for ${JSON.stringify(value)} was not found`);
  return row;
}

function countStandaloneNumber(text, value) {
  const pattern = new RegExp(`(?:^|[^0-9.])${String(value).replace(".", "\\.")}(?=$|[^0-9.])`, "gu");
  return [...text.matchAll(pattern)].length;
}

function assertLabelValue(rows, labels, expected, label) {
  const accepted = Array.isArray(labels) ? labels : [labels];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    for (let column = 0; column < row.length; column += 1) {
      if (!accepted.some((candidate) => row[column].includes(candidate))) continue;
      if (row.some((cell, index) => index !== column && cell === String(expected))) {
        return;
      }
      if (rows[rowIndex + 1]?.[column] === String(expected)) return;
    }
  }
  assert.fail(`${label}: ${accepted.join("/")}=${expected} was not found`);
}

function captureProjectState(project, rootIds = []) {
  return {
    info: projectInfo(project),
    history: projectQuery("history", project, ["--after", "0", "--limit", "50"]),
    tree: projectQuery("tree", project),
    progress: projectQuery("progress", project),
    roots: rootIds.map((rootId) =>
      projectQuery("progress", project, ["--root", rootId]),
    ),
  };
}

function richProject(t) {
  const fixture = createProject(t, "pm-progress-rich-");
  const privateLocalPath = "/synthetic/private/local/path/PROGRESS-074";
  const privateMarkers = [
    "PRIVATE_PROJECT_NAME_074",
    "PRIVATE_PROJECT_OBJECTIVE_074",
    "PRIVATE_INPUT_RAW_074",
    "PRIVATE_INPUT_SOURCE_074",
    "PRIVATE_OBSERVATION_074",
    "PRIVATE_FACT_KEY_074",
    "PRIVATE_FACT_VALUE_074",
    "PRIVATE_QUESTION_TEXT_074",
    "PRIVATE_QUESTION_DECISION_074",
    "PRIVATE_DESCRIPTION_074",
    "PRIVATE_ACCEPTANCE_074",
    "PRIVATE_EVIDENCE_074",
    "PRIVATE_CATEGORY_074",
    "PRIVATE_OWNER_074",
    "PRIVATE_LEDGER_TITLE_074",
    "PRIVATE_LEDGER_DESCRIPTION_074",
    "PRIVATE_LEDGER_CONCLUSION_074",
    "PRIVATE_LEDGER_EVIDENCE_074",
    "PRIVATE_WORKLOAD_RATIONALE_074",
    "PRIVATE_AUDIT_ACTOR_074",
    "PRIVATE_AUDIT_REASON_074",
    "U-CONFIRM-074",
    "U-ANSWER-074",
    "O-OBSERVE-074",
    "Q-PRIVATE-074",
    "LEDGER-PRIVATE-074",
    "PRIVATE.FACT.074",
    privateLocalPath,
    fixture.project,
  ];

  applyChanges(
    fixture.project,
    [
      input(
        "U-CONFIRM-074",
        "user",
        `PRIVATE_INPUT_RAW_074 ${fixture.project}`,
        "PRIVATE_INPUT_SOURCE_074",
      ),
      input(
        "U-ANSWER-074",
        "user",
        "PRIVATE_QUESTION_DECISION_074",
        "PRIVATE_INPUT_SOURCE_074",
      ),
      input(
        "O-OBSERVE-074",
        "observation",
        "PRIVATE_OBSERVATION_074",
        "PRIVATE_INPUT_SOURCE_074",
      ),
      {
        op: "project.update",
        patch: {
          name: "PRIVATE_PROJECT_NAME_074",
          objective: `PRIVATE_PROJECT_OBJECTIVE_074 ${privateLocalPath}`,
        },
      },
      {
        op: "fact.set",
        key: "PRIVATE.FACT.074",
        value: "PRIVATE_FACT_KEY_074 PRIVATE_FACT_VALUE_074",
        certainty: "confirmed",
        inputId: "U-CONFIRM-074",
      },
      {
        op: "question.add",
        id: "Q-PRIVATE-074",
        text: "PRIVATE_QUESTION_TEXT_074",
        inputId: "U-CONFIRM-074",
      },
      {
        op: "question.answer",
        id: "Q-PRIVATE-074",
        answerInputId: "U-ANSWER-074",
        decision: "PRIVATE_QUESTION_DECISION_074",
      },
      node("NODE-A0-074", "Ready Root 074", {
        description: "PRIVATE_DESCRIPTION_074",
        category: "PRIVATE_CATEGORY_074",
        inputId: "U-CONFIRM-074",
        questionIds: ["Q-PRIVATE-074"],
      }),
      node("NODE-A1-074", "Done title 074 | <tag>", {
        parentId: "NODE-A0-074",
        state: "done",
        acceptance: "PRIVATE_ACCEPTANCE_074 done",
        evidence: "PRIVATE_EVIDENCE_074 done",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-A2-074", "Active title 074 & detail", {
        parentId: "NODE-A0-074",
        state: "in_progress",
        acceptance: "PRIVATE_ACCEPTANCE_074 active",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-A3-074", "Planned title 074", {
        parentId: "NODE-A0-074",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-A4-074", "Cancelled title 074", {
        parentId: "NODE-A0-074",
        state: "cancelled",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-M0-074", "Missing Root 074", {
        state: "blocked",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-M1-074", "Known done title 074", {
        parentId: "NODE-M0-074",
        state: "done",
        acceptance: "PRIVATE_ACCEPTANCE_074 known",
        evidence: "PRIVATE_EVIDENCE_074 known",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-M2-074", "Missing weight title 074", {
        parentId: "NODE-M0-074",
        state: "blocked",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-Y0-074", "Empty Root 074", {
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-Y1-074", "Empty cancelled title 074", {
        parentId: "NODE-Y0-074",
        state: "cancelled",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-Z0-074", "Conflict Root 074", {
        state: "cancelled",
        inputId: "U-CONFIRM-074",
      }),
      node("NODE-Z1-074", "Conflict child title 074", {
        parentId: "NODE-Z0-074",
        inputId: "U-CONFIRM-074",
      }),
      propose(
        "WORK-A1-074",
        "NODE-A1-074",
        1,
        "PRIVATE_WORKLOAD_RATIONALE_074 A1",
      ),
      confirm("WORK-A1-074"),
      propose(
        "WORK-A2-074",
        "NODE-A2-074",
        3,
        "PRIVATE_WORKLOAD_RATIONALE_074 A2",
      ),
      confirm("WORK-A2-074"),
      propose(
        "WORK-A3-074",
        "NODE-A3-074",
        2,
        "PRIVATE_WORKLOAD_RATIONALE_074 A3",
      ),
      confirm("WORK-A3-074"),
      propose(
        "WORK-M1-074",
        "NODE-M1-074",
        8,
        "PRIVATE_WORKLOAD_RATIONALE_074 M1",
      ),
      confirm("WORK-M1-074"),
      propose(
        "WORK-Z1-074",
        "NODE-Z1-074",
        5,
        "PRIVATE_WORKLOAD_RATIONALE_074 Z1",
      ),
      confirm("WORK-Z1-074"),
      {
        op: "owner.set",
        nodeId: "NODE-A2-074",
        owner: "PRIVATE_OWNER_074",
        inputId: "U-CONFIRM-074",
      },
      {
        op: "ledger.add",
        id: "LEDGER-PRIVATE-074",
        kind: "risk",
        title: "PRIVATE_LEDGER_TITLE_074",
        inputId: "U-CONFIRM-074",
        description: "PRIVATE_LEDGER_DESCRIPTION_074",
        nodeIds: ["NODE-A0-074", "NODE-A2-074"],
      },
      {
        op: "ledger.close",
        id: "LEDGER-PRIVATE-074",
        inputId: "U-CONFIRM-074",
        conclusion: "PRIVATE_LEDGER_CONCLUSION_074",
        evidence: "PRIVATE_LEDGER_EVIDENCE_074",
      },
    ],
    {
      actor: "PRIVATE_AUDIT_ACTOR_074",
      reason: "PRIVATE_AUDIT_REASON_074",
    },
  );

  privateMarkers.push(
    "NODE-A0-074",
    "NODE-A1-074",
    "NODE-A2-074",
    "NODE-A3-074",
    "NODE-A4-074",
    "NODE-M0-074",
    "NODE-M1-074",
    "NODE-M2-074",
    "NODE-Y0-074",
    "NODE-Y1-074",
    "NODE-Z0-074",
    "NODE-Z1-074",
    "WORK-A1-074",
    "WORK-A2-074",
    "WORK-A3-074",
    "WORK-M1-074",
    "WORK-Z1-074",
  );

  return {
    ...fixture,
    privateMarkers,
    rootIds: ["NODE-A0-074", "NODE-M0-074", "NODE-Y0-074", "NODE-Z0-074"],
  };
}

function assertSummary(source, info) {
  const rows = summaryRows(source);
  assertLabelValue(rows, "计划版本", info.revision, "summary revision");
  assertLabelValue(
    rows,
    ["UTC日期", "日期（UTC）", "UTC 日期", "版本日期"],
    new Date(info.updatedAt).toISOString().slice(0, 10),
    "summary UTC date",
  );

  const ready = rowContaining(rows, "Ready Root 074", "ready root").join(" ");
  assert.ok(countStandaloneNumber(ready, 1) >= 1, "ready completed points");
  assert.ok(countStandaloneNumber(ready, 6) >= 1, "ready total points");
  assert.match(ready, /16\.67\s*%/u, "ready percentage");

  for (const title of ["Missing Root 074", "Conflict Root 074"]) {
    const row = rowContaining(rows, title, title).join(" ");
    assert.ok((row.match(/—/gu) ?? []).length >= 3, `${title}: no partial estimate`);
  }

  const empty = rowContaining(rows, "Empty Root 074", "empty root").join(" ");
  assert.ok(countStandaloneNumber(empty, 0) >= 2, "empty root points");
  assert.ok(empty.includes("—"), "empty root percentage");

  assertLabelValue(rows, ["计划中", "planned"], 4, "planned count");
  assertLabelValue(rows, ["进行中", "in_progress"], 1, "in-progress count");
  assertLabelValue(rows, ["受阻", "blocked"], 2, "blocked count");
  assertLabelValue(rows, ["已完成", "done"], 2, "done count");
  assertLabelValue(rows, ["已取消", "cancelled"], 3, "cancelled count");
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

function startRevisionWriter(project, batchFile, initialRevision) {
  const script = `
    import { spawnSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
    let revision = Number(process.env.PM_START_REVISION);
    let running = true;
    let reported = false;
    process.on("message", (message) => {
      if (message?.type === "stop") running = false;
    });
    const report = (message) => {
      if (reported) return;
      reported = true;
      process.send(message, () => process.disconnect());
    };
    process.send({ type: "ready", revision });
    try {
      for (let index = 0; running && index < 2000; index += 1) {
        const nextRevision = revision + 1;
        const batch = {
          expectedRevision: revision,
          actor: "synthetic-progress-race-writer",
          reason: "change two titles atomically during progress generation",
          changes: [
            { op: "node.update", id: "R000", patch: { title: \`Race R000 revision \${nextRevision}\` } },
            { op: "node.update", id: "R001", patch: { title: \`Race R001 revision \${nextRevision}\` } },
          ],
        };
        writeFileSync(process.env.PM_BATCH_FILE, JSON.stringify(batch) + "\\n");
        const result = spawnSync(
          process.execPath,
          [process.env.PM_PROJECT_CLI, "apply", "--project", process.env.PM_PROJECT, "--file", process.env.PM_BATCH_FILE],
          { encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
        );
        if (result.error || result.signal || result.status !== 0) {
          throw new Error(\`writer apply failed: \${result.status}/\${result.signal}: \${result.stderr}\`);
        }
        revision = JSON.parse(result.stdout).revision;
        if (index === 0) process.send({ type: "tick", revision });
        await wait();
      }
      report({ type: "done", revision });
    } catch (error) {
      report({ type: "failure", message: error?.message ?? "writer failed", revision });
    }
  `;

  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      PM_PROJECT: project,
      PM_BATCH_FILE: batchFile,
      PM_PROJECT_CLI: projectCliPath,
      PM_START_REVISION: String(initialRevision),
    },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  let readyResolve;
  let readyReject;
  let tickResolve;
  let tickReject;
  let doneResolve;
  let doneReject;
  let reported = false;
  const ready = new Promise((resolvePromise, rejectPromise) => {
    readyResolve = resolvePromise;
    readyReject = rejectPromise;
  });
  const tick = new Promise((resolvePromise, rejectPromise) => {
    tickResolve = resolvePromise;
    tickReject = rejectPromise;
  });
  const done = new Promise((resolvePromise, rejectPromise) => {
    doneResolve = resolvePromise;
    doneReject = rejectPromise;
  });

  child.on("message", (message) => {
    if (message?.type === "ready") readyResolve(message);
    if (message?.type === "tick") tickResolve(message);
    if (message?.type === "done" || message?.type === "failure") {
      reported = true;
      if (message.type === "failure") {
        const error = new Error(message.message);
        tickReject(error);
      }
      doneResolve(message);
    }
  });
  child.on("error", (error) => {
    readyReject(error);
    tickReject(error);
    doneReject(error);
  });
  child.on("exit", (code, signal) => {
    if (!reported) {
      const error = new Error(
        `revision writer exited before reporting (${code}/${signal}): ${stderr}`,
      );
      readyReject(error);
      tickReject(error);
      doneReject(error);
    }
  });
  ready.catch(() => {});
  tick.catch(() => {});
  done.catch(() => {});
  return { child, ready, tick, done, stopPromise: null };
}

async function stopRevisionWriter(worker) {
  if (worker.stopPromise) return worker.stopPromise;
  worker.stopPromise = (async () => {
    if (worker.child.exitCode === null && worker.child.signalCode === null) {
      try {
        worker.child.send({ type: "stop" });
      } catch {}
    }
    try {
      return await withTimeout(worker.done, 15_000, "revision writer completion");
    } catch (error) {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        const exited = once(worker.child, "exit");
        worker.child.kill("SIGKILL");
        await withTimeout(exited, 10_000, "revision writer forced exit");
      }
      throw error;
    } finally {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        const exited = once(worker.child, "exit");
        worker.child.kill("SIGKILL");
        await withTimeout(exited, 10_000, "revision writer cleanup");
      }
    }
  })();
  return worker.stopPromise;
}

function createRaceProject(t) {
  const fixture = createProject(t, "pm-progress-race-");
  const changes = [
    input(
      "U-RACE",
      "user",
      "Synthetic confirmation for race weights",
      "synthetic race fixture",
    ),
  ];
  for (let index = 0; index < 100; index += 1) {
    const id = `R${String(index).padStart(3, "0")}`;
    changes.push(node(id, `Race ${id} base`));
  }
  applyChanges(fixture.project, changes);
  for (let offset = 0; offset < 100; offset += 50) {
    const workloadChanges = [];
    for (let index = offset; index < offset + 50; index += 1) {
      const id = `R${String(index).padStart(3, "0")}`;
      workloadChanges.push(propose(`W${id}`, id, 1), confirm(`W${id}`, "U-RACE"));
    }
    applyChanges(fixture.project, workloadChanges);
  }
  const titleRevision = projectInfo(fixture.project).revision + 1;
  applyChanges(fixture.project, [
    {
      op: "node.update",
      id: "R000",
      patch: { title: `Race R000 revision ${titleRevision}` },
    },
    {
      op: "node.update",
      id: "R001",
      patch: { title: `Race R001 revision ${titleRevision}` },
    },
  ]);
  return fixture;
}

function assertRaceSnapshot(source, revision) {
  const matches = [...source.matchAll(/Race (R00[01]) revision (\d+)/gu)];
  assert.ok(matches.length >= 2, "race titles were not rendered");
  const seen = new Set();
  for (const match of matches) {
    seen.add(match[1]);
    assert.equal(Number(match[2]), revision, `mixed title at revision ${revision}`);
  }
  assert.deepEqual([...seen].sort(), ["R000", "R001"]);
}

test("help and strict argument errors are structured and do not initialize a project", (t) => {
  const cwd = temporaryDirectory(t, "pm-progress-help-");
  const help = assertJsonSuccess(
    runProgress(["--help"], { cwd }),
    "progress help",
  );
  assert.match(JSON.stringify(help), /progress-cli\.js/u);
  assert.match(JSON.stringify(help), /write/u);
  assert.match(JSON.stringify(help), /check/u);
  assert.equal(existsSync(join(cwd, ".pm")), false);

  const secret = "SECRET_PROGRESS_ARGUMENT_074";
  const invalid = [
    [],
    ["unknown"],
    ["write"],
    ["check"],
    ["write", "--project"],
    ["write", "--project", cwd, "--project", cwd],
    ["check", "--project", cwd, "--out", "a", "--out", "b"],
    ["write", "--project", cwd, "--out"],
    ["write", "--project", cwd, "--unknown", secret],
    ["check", "--project", cwd, "extra"],
    ["--help", "extra"],
  ];
  for (const [index, args] of invalid.entries()) {
    const result = runProgress(args, { cwd });
    const payload = assertFailure(result, "INVALID_ARGUMENT", `invalid arguments ${index}`);
    assert.equal(JSON.stringify(payload).includes(secret), false, "secret leaked");
  }

  for (const command of ["write", "check"]) {
    const result = runProgress([command, "--project", cwd], { cwd });
    assertFailure(result, "NOT_INITIALIZED", `${command} uninitialized project`);
  }
  assert.equal(existsSync(join(cwd, ".pm")), false);
  assert.equal(existsSync(join(cwd, "PROGRESS.md")), false);
});

test("write renders every contracted row, exact tree tables, deterministic UTF-8 bytes, and no private fields", (t) => {
  const fixture = richProject(t);
  const output = join(fixture.project, "PROGRESS.md");
  const copy = join(fixture.root, "second progress snapshot.md");
  const before = captureProjectState(fixture.project, fixture.rootIds);
  const expectedAll = assertTreeSuccess(
    runTree(["plan", "--project", fixture.project]),
    "expected all-task tree table",
  );
  const expectedUnfinished = assertTreeSuccess(
    runTree(["plan", "--project", fixture.project, "--unfinished"]),
    "expected unfinished tree table",
  );

  const firstPayload = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "write default progress snapshot",
  );
  const first = readUtf8(output);
  assertWritePayload(
    firstPayload,
    {
      cwd: repositoryRoot,
      out: output,
      revision: before.info.revision,
      changed: true,
      bytes: first.bytes.length,
    },
    "default write payload",
  );

  assert.equal(first.text.charCodeAt(0), MARKER.charCodeAt(0), "UTF-8 BOM present");
  assert.equal(first.text.split("\n")[0], MARKER, "marker line");
  assert.equal(first.text.includes("\r"), false, "CR line ending found");
  assert.equal(first.text.endsWith("\n"), true, "missing final newline");
  assert.equal(first.text.endsWith("\n\n"), false, "more than one final newline");
  assert.ok(first.text.indexOf("# 进度") > 0, "main heading missing");
  assert.ok(
    first.text.indexOf("# 进度") < first.text.indexOf("## 没有百分比的原因"),
    "main heading order",
  );
  assert.ok(
    first.text.indexOf("## 没有百分比的原因") <
      first.text.indexOf("## 未完成"),
    "gap-reason section order",
  );
  assert.ok(
    first.text.indexOf("## 未完成") < first.text.indexOf("## 全部任务"),
    "section order",
  );

  const beforeSummary = first.text.slice(
    0,
    first.text.indexOf("## 没有百分比的原因"),
  );
  const headingIndex = beforeSummary.split("\n").indexOf("# 进度");
  const summaryTableStart = beforeSummary.split("\n").findIndex((line) => line.startsWith("|"));
  const explanation = beforeSummary
    .split("\n")
    .slice(headingIndex + 1, summaryTableStart)
    .filter((line) => line !== "");
  assert.equal(explanation.length, 1, "snapshot explanation must be one line");
  assert.match(explanation[0], /计划库/u);
  assert.match(explanation[0], /快照/u);
  assert.match(explanation[0], /不是备份/u);
  assert.match(explanation[0], /(?:不要|请勿).*(?:手改|手工|编辑|修改)/u);

  assertSummary(first.text, before.info);
  assert.equal(
    tableAfterHeading(first.text, "## 没有百分比的原因"),
    [
      "| 根节点 | 原因 | 叶子数 | 下一步 |",
      "| --- | --- | ---: | --- |",
      "| Missing Root 074 | 缺已确认权重 | 1 | `workload.propose`后由用户`workload.confirm` |",
      "| Conflict Root 074 | 范围冲突 | 1 | 取消冲突叶子或恢复已取消祖先 |",
      "",
    ].join("\n"),
    "gap-reason table",
  );
  assert.equal(
    tableAfterHeading(first.text, "## 未完成"),
    expectedUnfinished,
    "unfinished table must reuse tree-table output",
  );
  assert.equal(
    tableAfterHeading(first.text, "## 全部任务"),
    expectedAll,
    "all-task table must reuse tree-table output",
  );
  assert.equal(first.text.endsWith(expectedAll), true, "unexpected content after all tasks");

  for (const marker of fixture.privateMarkers) {
    assert.equal(first.text.includes(marker), false, `private marker leaked: ${marker}`);
  }
  assert.doesNotMatch(first.text, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u);
  assert.equal(first.text.includes(before.info.updatedAt), false, "timestamp leaked");

  const copyPayload = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project, "--out", copy]),
    "write second deterministic snapshot",
  );
  const copied = readUtf8(copy);
  assertWritePayload(
    copyPayload,
    {
      cwd: repositoryRoot,
      out: copy,
      revision: before.info.revision,
      changed: true,
      bytes: copied.bytes.length,
    },
    "second write payload",
  );
  assert.deepEqual(copied.bytes, first.bytes, "same revision changed bytes");

  const oldTime = new Date("2001-02-03T04:05:06.000Z");
  utimesSync(output, oldTime, oldTime);
  const statBefore = statSync(output, { bigint: true });
  const unchangedPayload = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "write unchanged progress snapshot",
  );
  assertWritePayload(
    unchangedPayload,
    {
      cwd: repositoryRoot,
      out: output,
      revision: before.info.revision,
      changed: false,
      bytes: first.bytes.length,
    },
    "unchanged write payload",
  );
  const statAfter = statSync(output, { bigint: true });
  assert.equal(statAfter.ino, statBefore.ino, "unchanged file inode changed");
  assert.equal(statAfter.mtimeNs, statBefore.mtimeNs, "unchanged file was rewritten");
  assert.deepEqual(readFileSync(output), first.bytes);

  const check = assertCheckPayload(
    runProgress(["check", "--project", fixture.project]),
    {
      cwd: repositoryRoot,
      out: output,
      revision: before.info.revision,
      current: true,
      status: 0,
    },
    "check current default snapshot",
  );
  assert.equal(check.current, true);
  assert.equal(statSync(output, { bigint: true }).mtimeNs, statBefore.mtimeNs);
  assert.deepEqual(
    captureProjectState(fixture.project, fixture.rootIds),
    before,
    "progress write/check changed the plan database",
  );
});

test("check reports missing, tampered, and stale snapshots with exit 2 and never writes", (t) => {
  const fixture = createProject(t, "pm-progress-check-");
  applyChanges(fixture.project, [node("CHECK-A", "Check task A")]);
  const output = join(fixture.project, "PROGRESS.md");
  let info = projectInfo(fixture.project);

  assertCheckPayload(
    runProgress(["check", "--project", fixture.project]),
    {
      cwd: repositoryRoot,
      out: output,
      revision: info.revision,
      current: false,
      status: 2,
    },
    "check missing snapshot",
  );
  assert.equal(existsSync(output), false, "check created a missing snapshot");

  assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "write check fixture",
  );
  const original = readFileSync(output);
  writeFileSync(output, `${original.toString("utf8")}tampered\n`);
  const tampered = readFileSync(output);
  const tamperedStat = statSync(output, { bigint: true });
  assertCheckPayload(
    runProgress(["check", "--project", fixture.project]),
    {
      cwd: repositoryRoot,
      out: output,
      revision: info.revision,
      current: false,
      status: 2,
    },
    "check tampered snapshot",
  );
  assert.deepEqual(readFileSync(output), tampered, "check rewrote tampered file");
  assert.equal(statSync(output, { bigint: true }).mtimeNs, tamperedStat.mtimeNs);

  const repaired = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "repair marked tampered snapshot",
  );
  assert.equal(repaired.changed, true);
  const revisionBeforeChange = info.revision;
  applyChanges(fixture.project, [node("CHECK-B", "Check task B")]);
  info = projectInfo(fixture.project);
  assert.equal(info.revision, revisionBeforeChange + 1);
  const staleBytes = readFileSync(output);
  const staleStat = statSync(output, { bigint: true });
  assertCheckPayload(
    runProgress(["check", "--project", fixture.project]),
    {
      cwd: repositoryRoot,
      out: output,
      revision: info.revision,
      current: false,
      status: 2,
    },
    "check stale plan revision",
  );
  assert.deepEqual(readFileSync(output), staleBytes, "check rewrote stale file");
  assert.equal(statSync(output, { bigint: true }).mtimeNs, staleStat.mtimeNs);

  const refreshed = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "refresh stale snapshot",
  );
  assert.equal(refreshed.revision, info.revision);
  assert.equal(refreshed.changed, true);
  assertCheckPayload(
    runProgress(["check", "--project", fixture.project]),
    {
      cwd: repositoryRoot,
      out: output,
      revision: info.revision,
      current: true,
      status: 0,
    },
    "check refreshed snapshot",
  );
});

test("projects with no unfinished nodes say 无, including an entirely empty plan", (t) => {
  const complete = createProject(t, "pm-progress-none-");
  applyChanges(complete.project, [
    input("U-CONFIRM-074", "user", "Synthetic completion", "synthetic fixture"),
    node("DONE-ROOT", "Completed root 074", {
      state: "done",
      acceptance: "Synthetic acceptance",
      evidence: "Synthetic evidence",
    }),
    node("CANCELLED-ROOT", "Cancelled root 074", { state: "cancelled" }),
    propose("W-DONE-ROOT", "DONE-ROOT", 1),
    confirm("W-DONE-ROOT"),
  ]);
  const completeOutput = join(complete.project, "PROGRESS.md");
  assertJsonSuccess(
    runProgress(["write", "--project", complete.project]),
    "write complete-only progress",
  );
  const completeSource = readFileSync(completeOutput, "utf8");
  assert.equal(firstContentAfterHeading(completeSource, "## 未完成"), "无");
  assert.equal(
    tableAfterHeading(completeSource, "## 全部任务"),
    assertTreeSuccess(
      runTree(["plan", "--project", complete.project]),
      "complete-only all-task tree",
    ),
  );
  const completeRows = summaryRows(completeSource);
  assertLabelValue(completeRows, ["计划中", "planned"], 0, "zero planned");
  assertLabelValue(completeRows, ["进行中", "in_progress"], 0, "zero active");
  assertLabelValue(completeRows, ["受阻", "blocked"], 0, "zero blocked");
  assertLabelValue(completeRows, ["已完成", "done"], 1, "one done");
  assertLabelValue(completeRows, ["已取消", "cancelled"], 1, "one cancelled");

  const empty = createProject(t, "pm-progress-empty-");
  const emptyOutput = join(empty.project, "PROGRESS.md");
  assertJsonSuccess(
    runProgress(["write", "--project", empty.project]),
    "write empty progress",
  );
  const emptySource = readFileSync(emptyOutput, "utf8");
  assert.equal(firstContentAfterHeading(emptySource, "## 未完成"), "无");
  assert.equal(
    tableAfterHeading(emptySource, "## 全部任务"),
    "| 任务 | 状态 | 点数 |\n| --- | --- | ---: |\n",
  );
  const emptyRows = summaryRows(emptySource);
  for (const labels of [
    ["计划中", "planned"],
    ["进行中", "in_progress"],
    ["受阻", "blocked"],
    ["已完成", "done"],
    ["已取消", "cancelled"],
  ]) {
    assertLabelValue(emptyRows, labels, 0, `empty status ${labels[0]}`);
  }
});

test("relative outputs use cwd, foreign files are protected, and an exact marker permits replacement", (t) => {
  const fixture = createProject(t, "pm-progress-existing-");
  applyChanges(fixture.project, [node("EXISTING-A", "Existing file task")]);
  const caller = temporaryDirectory(t, "pm-progress-caller-");
  const exportsDirectory = join(caller, "exports");
  mkdirSync(exportsDirectory);
  const relativeOut = join("exports", "relative progress.md");
  const expectedOut = join(caller, relativeOut);
  const info = projectInfo(fixture.project);

  const relativePayload = assertJsonSuccess(
    runProgress(
      ["write", "--project", fixture.project, "--out", relativeOut],
      { cwd: caller },
    ),
    "write relative output",
  );
  const relativeBytes = readFileSync(expectedOut);
  assertWritePayload(
    relativePayload,
    {
      cwd: caller,
      out: expectedOut,
      revision: info.revision,
      changed: true,
      bytes: relativeBytes.length,
    },
    "relative output payload",
  );
  assert.equal(existsSync(join(fixture.project, "exports", "relative progress.md")), false);

  const foreign = join(exportsDirectory, "foreign.md");
  const foreignBytes = Buffer.from("FOREIGN FILE 074\n");
  writeFileSync(foreign, foreignBytes);
  assertFailure(
    runProgress(["write", "--project", fixture.project, "--out", foreign]),
    "FILE_EXISTS",
    "protect foreign file",
  );
  assert.deepEqual(readFileSync(foreign), foreignBytes);
  assertCheckPayload(
    runProgress(["check", "--project", fixture.project, "--out", foreign]),
    {
      cwd: repositoryRoot,
      out: foreign,
      revision: info.revision,
      current: false,
      status: 2,
    },
    "check foreign file",
  );
  assert.deepEqual(readFileSync(foreign), foreignBytes);

  const fakeMarker = join(exportsDirectory, "fake-marker.md");
  const fakeMarkerBytes = Buffer.from(`${MARKER} trailing text\nold\n`);
  writeFileSync(fakeMarker, fakeMarkerBytes);
  assertFailure(
    runProgress(["write", "--project", fixture.project, "--out", fakeMarker]),
    "FILE_EXISTS",
    "reject inexact marker",
  );
  assert.deepEqual(readFileSync(fakeMarker), fakeMarkerBytes);

  const marked = join(exportsDirectory, "marked.md");
  writeFileSync(marked, `${MARKER}\nold generated content\n`);
  const markedPayload = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project, "--out", marked]),
    "replace exact marked file",
  );
  assert.equal(markedPayload.changed, true);
  assert.equal(readFileSync(marked, "utf8").split("\n")[0], MARKER);
  assert.equal(readFileSync(marked, "utf8").includes("old generated content"), false);
});

test("write rejects .pm targets, symlink targets or parents, non-files, and a symlinked project parent", (t) => {
  const fixture = createProject(t, "pm-progress-paths-");
  applyChanges(fixture.project, [node("PATH-A", "Path safety task")]);

  const inPm = join(fixture.project, ".pm", "PROGRESS.md");
  assertFailure(
    runProgress(["write", "--project", fixture.project, "--out", inPm]),
    "UNSAFE_PATH",
    "reject .pm output",
  );
  assert.equal(existsSync(inPm), false);

  const victim = join(fixture.root, "victim.md");
  writeFileSync(victim, "VICTIM UNCHANGED 074\n");
  const targetLink = join(fixture.root, "target-link.md");
  symlinkSync(victim, targetLink);
  assertFailure(
    runProgress(["write", "--project", fixture.project, "--out", targetLink]),
    "UNSAFE_PATH",
    "reject symlink target",
  );
  assert.equal(readFileSync(victim, "utf8"), "VICTIM UNCHANGED 074\n");

  const realParent = join(fixture.root, "real-parent");
  const linkedParent = join(fixture.root, "linked-parent");
  mkdirSync(realParent);
  symlinkSync(realParent, linkedParent, "dir");
  const throughParentLink = join(linkedParent, "progress.md");
  assertFailure(
    runProgress([
      "write",
      "--project",
      fixture.project,
      "--out",
      throughParentLink,
    ]),
    "UNSAFE_PATH",
    "reject symlink parent",
  );
  assert.equal(existsSync(join(realParent, "progress.md")), false);

  const directoryTarget = join(fixture.root, "directory-target");
  mkdirSync(directoryTarget);
  assertFailure(
    runProgress([
      "write",
      "--project",
      fixture.project,
      "--out",
      directoryTarget,
    ]),
    "UNSAFE_PATH",
    "reject directory target",
  );

  const projectAlias = join(fixture.root, "project-alias");
  symlinkSync(fixture.project, projectAlias, "dir");
  assertFailure(
    runProgress(["write", "--project", projectAlias]),
    "UNSAFE_PATH",
    "reject default output through symlinked project",
  );
  assert.equal(existsSync(join(fixture.project, "PROGRESS.md")), false);
});

test(
  "a failed atomic replacement preserves the original and leaves no temporary file",
  { skip: process.platform === "win32" && "Windows没有POSIX权限位" },
  (t) => {
    const fixture = createProject(t, "pm-progress-atomic-");
    applyChanges(fixture.project, [node("ATOMIC-A", "Atomic write task")]);
    const outputDirectory = join(fixture.root, "read-only-output");
    mkdirSync(outputDirectory);
    const output = join(outputDirectory, "PROGRESS.md");
    const original = Buffer.from(`${MARKER}\nORIGINAL_ATOMIC_FAILURE_074\n`);
    writeFileSync(output, original);

    const runOptions = {};
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      chmodSync(fixture.root, 0o755);
      chmodSync(fixture.project, 0o755);
      chmodSync(join(fixture.project, ".pm"), 0o755);
      chmodSync(join(fixture.project, ".pm", "project.sqlite"), 0o666);
      runOptions.uid = 65534;
      runOptions.gid = 65534;
    }

    const beforeEntries = readdirSync(outputDirectory).sort();
    let result;
    chmodSync(outputDirectory, 0o555);
    try {
      result = runProgress(
        ["write", "--project", fixture.project, "--out", output],
        runOptions,
      );
    } finally {
      chmodSync(outputDirectory, 0o700);
    }
    assertStructuredFailure(result, "read-only atomic write failure");
    assert.deepEqual(readFileSync(output), original, "original file changed");
    assert.deepEqual(
      readdirSync(outputDirectory).sort(),
      beforeEntries,
      "temporary file remained after failure",
    );
  },
);

test("write never invokes Git and never edits .gitignore", (t) => {
  const fixture = createProject(t, "pm-progress-no-git-");
  applyChanges(fixture.project, [node("NO-GIT-A", "No Git task")]);
  mkdirSync(join(fixture.project, ".git"));
  const ignore = join(fixture.project, ".gitignore");
  const ignoreBytes = Buffer.from(".pm/\nKEEP-THIS-LINE-074\n");
  writeFileSync(ignore, ignoreBytes);

  const fakeBin = join(fixture.root, "fake-bin");
  mkdirSync(fakeBin);
  const invocationMarker = join(fixture.root, "git-was-invoked.txt");
  const fakeGit = join(fakeBin, "git");
  writeFileSync(
    fakeGit,
    `#!${process.execPath}\nimport("node:fs").then(({ writeFileSync: write }) => {\n  write(process.env.PM_FAKE_GIT_MARKER, process.argv.slice(2).join("\\0"));\n  process.exitCode = 97;\n});\n`,
  );
  chmodSync(fakeGit, 0o755);

  assertJsonSuccess(
    runProgress(["write", "--project", fixture.project], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        PM_FAKE_GIT_MARKER: invocationMarker,
      },
    }),
    "write without Git",
  );
  assert.equal(existsSync(invocationMarker), false, "progress command invoked Git");
  assert.deepEqual(readFileSync(ignore), ignoreBytes, ".gitignore changed");
});

test("titles containing GitHub-style @names are rendered without raw notification tokens", (t) => {
  const fixture = createProject(t, "pm-progress-mentions-");
  applyChanges(fixture.project, [
    node("MENTION-ROOT", "Mention root @progressacceptancebot"),
    node("MENTION-CHILD", "Mention child @anotherprogressbot", {
      parentId: "MENTION-ROOT",
    }),
  ]);
  const output = join(fixture.project, "PROGRESS.md");
  assertJsonSuccess(
    runProgress(["write", "--project", fixture.project]),
    "write mention-safe progress",
  );
  const source = readFileSync(output, "utf8");
  for (const name of ["progressacceptancebot", "anotherprogressbot"]) {
    assert.equal(source.includes(`@${name}`), false, `raw mention leaked: @${name}`);
    assert.equal(source.includes(name), true, `title text disappeared: ${name}`);
  }
});

test("continuous public-CLI writes yield coherent revisions and exhaust retries as BUSY", async (t) => {
  const fixture = createRaceProject(t);
  const output = join(fixture.project, "race-progress.md");
  const initial = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project, "--out", output], {
      timeout: 30_000,
    }),
    "initial race snapshot",
  );
  assertRaceSnapshot(readFileSync(output, "utf8"), initial.revision);

  const batchFile = join(fixture.root, "race-writer-batch.json");
  const writer = startRevisionWriter(
    fixture.project,
    batchFile,
    projectInfo(fixture.project).revision,
  );
  t.after(async () => {
    try {
      await stopRevisionWriter(writer);
    } catch {}
  });

  let busyCount = 0;
  try {
    await withTimeout(writer.ready, 10_000, "revision writer ready");
    await withTimeout(writer.tick, 20_000, "revision writer first change");
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const before = readFileSync(output);
      const result = runProgress(
        ["write", "--project", fixture.project, "--out", output],
        { timeout: 30_000 },
      );
      assertFinished(result, `concurrent progress attempt ${attempt}`);
      if (result.status === 0) {
        assert.equal(result.stderr, "");
        const payload = parseSingleJsonLine(
          result.stdout,
          `concurrent progress attempt ${attempt}`,
        );
        exactKeys(payload, ["out", "revision", "changed", "bytes"], "race write");
        assertRaceSnapshot(readFileSync(output, "utf8"), payload.revision);
      } else {
        assertFailure(result, "BUSY", `concurrent progress attempt ${attempt}`);
        assert.deepEqual(readFileSync(output), before, "BUSY changed the output file");
        busyCount += 1;
      }
      assert.deepEqual(
        readdirSync(fixture.project).sort(),
        [".pm", "race-progress.md"],
        "concurrent write left a temporary file",
      );
      if (busyCount > 0) break;
    }
    assert.ok(busyCount > 0, "continuous revision changes never produced BUSY");
  } finally {
    await stopRevisionWriter(writer);
  }

  const stableInfo = projectInfo(fixture.project);
  const stable = assertJsonSuccess(
    runProgress(["write", "--project", fixture.project, "--out", output], {
      timeout: 30_000,
    }),
    "stable write after race",
  );
  assert.equal(stable.revision, stableInfo.revision);
  assertRaceSnapshot(readFileSync(output, "utf8"), stable.revision);
});
