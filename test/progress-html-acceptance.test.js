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
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  readProgressSnapshot,
  renderProgressFile,
} from "../src/progress-file.js";
import { ProjectStore } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const progressCliPath = fileURLToPath(
  new URL("../src/progress-cli.js", import.meta.url),
);
const htmlCliPath = fileURLToPath(new URL("../src/html-cli.js", import.meta.url));
const PROGRESS_MARKER = "<!-- pm-skill progress v1: generated, do not edit -->";
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

function batch(expectedRevision, changes) {
  return {
    expectedRevision,
    actor: "progress-html-acceptance-tester",
    reason: "exercise contract T-098",
    changes,
  };
}

function createProject(t, prefix = "pm-progress-html-acceptance-") {
  const root = temporaryDirectory(t, prefix);
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Progress HTML acceptance project",
    objective: "Generate public progress snapshots",
  });

  const markers = {
    description: "T098-PRIVATE-DESCRIPTION-7EAC2C",
    acceptance: "T098-PRIVATE-ACCEPTANCE-4D81B6",
    evidence: "T098-PRIVATE-EVIDENCE-9F3A50",
  };
  const store = new ProjectStore(project);
  try {
    store.apply(
      batch(1, [
        {
          op: "input.add",
          id: "U-T098-WEIGHT",
          kind: "user",
          text: "Confirm the synthetic T-098 workload",
          source: "acceptance fixture",
        },
        {
          op: "node.add",
          id: "T098-ROOT",
          title: "T-098 public root",
          description: markers.description,
          acceptance: markers.acceptance,
          evidence: markers.evidence,
        },
        {
          op: "workload.propose",
          id: "W-T098-ROOT",
          nodeId: "T098-ROOT",
          points: 2,
          rationale: "Synthetic T-098 estimate",
        },
        {
          op: "workload.confirm",
          id: "W-T098-ROOT",
          inputId: "U-T098-WEIGHT",
        },
      ]),
    );
  } finally {
    store.close();
  }
  return { root, project, markers };
}

function applyPlanChange(project) {
  const store = new ProjectStore(project);
  try {
    const revision = store.info().revision;
    return store.apply(
      batch(revision, [
        {
          op: "node.add",
          id: `T098-CHANGE-${revision}`,
          title: `T-098 changed node ${revision}`,
        },
      ]),
    );
  } finally {
    store.close();
  }
}

function expectedProgress(project) {
  const store = new ProjectStore(project);
  try {
    return renderProgressFile(readProgressSnapshot(store));
  } finally {
    store.close();
  }
}

function runNode(script, args, options = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: options.cwd ?? repositoryRoot,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runProgress(args, options = {}) {
  return runNode(progressCliPath, args, options);
}

function runHtml(args, options = {}) {
  return runNode(htmlCliPath, args, options);
}

function parseJsonLine(text, label) {
  assert.equal(text.endsWith("\n"), true, `${label}: missing final newline`);
  assert.equal(text.slice(0, -1).includes("\n"), false, `${label}: not one line`);
  return JSON.parse(text);
}

function assertSuccess(result, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error}`);
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return parseJsonLine(result.stdout, `${label} stdout`);
}

function assertCheck(result, status, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error}`);
  assert.equal(result.status, status, `${label}: ${result.stderr}`);
  assert.equal(result.stderr, "", `${label}: stderr`);
  return parseJsonLine(result.stdout, `${label} stdout`);
}

function assertFailure(result, code, label) {
  assert.equal(result.error, undefined, `${label}: ${result.error}`);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.equal(result.stdout, "", `${label}: stdout`);
  const payload = parseJsonLine(result.stderr, `${label} stderr`);
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, "string");
  assert.notEqual(payload.error.message.length, 0);
}

function assertMarker(path, marker) {
  const prefix = readFileSync(path).subarray(0, 512).toString("utf8");
  assert.ok(prefix.includes(marker), `${path}: missing ${marker}`);
}

function assertHtmlWritePayload(payload, htmlDir, label) {
  assert.deepEqual(Object.keys(payload).sort(), [
    "bytes",
    "changed",
    "html",
    "out",
    "revision",
  ]);
  assert.deepEqual(Object.keys(payload.html).sort(), ["dir", "gantt", "plan"]);
  assert.equal(resolve(repositoryRoot, payload.html.dir), htmlDir, `${label}: dir`);
  for (const page of ["plan", "gantt"]) {
    assert.deepEqual(Object.keys(payload.html[page]).sort(), ["bytes", "changed"]);
    assert.equal(typeof payload.html[page].changed, "boolean");
    assert.equal(typeof payload.html[page].bytes, "number");
    assert.ok(payload.html[page].bytes > 0);
  }
}

test("H1 write --html-dir creates marked public plan and Gantt pages", (t) => {
  const { root, project, markers } = createProject(t, "pm-progress-html-h1-");
  const htmlDir = join(root, "delivery-html");
  assert.equal(existsSync(htmlDir), false);

  const payload = assertSuccess(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "progress write with HTML",
  );
  assertHtmlWritePayload(payload, htmlDir, "H1");
  assert.equal(payload.html.plan.changed, true);
  assert.equal(payload.html.gantt.changed, true);

  const planPath = join(htmlDir, "plan.html");
  const ganttPath = join(htmlDir, "gantt.html");
  assertMarker(planPath, PLAN_MARKER);
  assertMarker(ganttPath, GANTT_MARKER);
  assert.equal(payload.html.plan.bytes, readFileSync(planPath).byteLength);
  assert.equal(payload.html.gantt.bytes, readFileSync(ganttPath).byteLength);

  const plan = readFileSync(planPath, "utf8");
  for (const marker of Object.values(markers)) {
    assert.equal(plan.includes(marker), false, `public plan leaked ${marker}`);
  }
});

test("H2 an unchanged second write reports both pages unchanged and preserves bytes", (t) => {
  const { root, project } = createProject(t, "pm-progress-html-h2-");
  const htmlDir = join(root, "delivery-html");
  assertSuccess(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "first progress HTML write",
  );
  const beforePlan = readFileSync(join(htmlDir, "plan.html"));
  const beforeGantt = readFileSync(join(htmlDir, "gantt.html"));

  const second = assertSuccess(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "second progress HTML write",
  );
  assertHtmlWritePayload(second, htmlDir, "H2");
  assert.equal(second.changed, false);
  assert.equal(second.html.plan.changed, false);
  assert.equal(second.html.gantt.changed, false);
  assert.deepEqual(readFileSync(join(htmlDir, "plan.html")), beforePlan);
  assert.deepEqual(readFileSync(join(htmlDir, "gantt.html")), beforeGantt);
});

test("H3 check identifies stale HTML after a plan change and write restores currency", (t) => {
  const { root, project } = createProject(t, "pm-progress-html-h3-");
  const htmlDir = join(root, "delivery-html");
  assertSuccess(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "initial progress HTML write",
  );
  applyPlanChange(project);

  const stale = assertCheck(
    runProgress(["check", "--project", project, "--html-dir", htmlDir]),
    2,
    "stale progress HTML check",
  );
  assert.deepEqual(Object.keys(stale).sort(), [
    "current",
    "html",
    "out",
    "revision",
  ]);
  assert.deepEqual(stale.html, { plan: false, gantt: false });
  assert.equal(stale.current, false);

  assertSuccess(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "refresh progress HTML",
  );
  const current = assertCheck(
    runProgress(["check", "--project", project, "--html-dir", htmlDir]),
    0,
    "current progress HTML check",
  );
  assert.deepEqual(current.html, { plan: true, gantt: true });
  assert.equal(current.current, true);
});

test("H4 omitting --html-dir preserves legacy write/check output and PROGRESS.md bytes", (t) => {
  const { project } = createProject(t, "pm-progress-html-h4-");
  const out = join(project, "PROGRESS.md");
  const expected = Buffer.from(expectedProgress(project), "utf8");

  const written = assertSuccess(
    runProgress(["write", "--project", project]),
    "legacy progress write",
  );
  assert.deepEqual(Object.keys(written), ["out", "revision", "changed", "bytes"]);
  assert.equal(written.out, out);
  assert.equal(written.changed, true);
  assert.equal(written.bytes, expected.byteLength);
  assert.deepEqual(readFileSync(out), expected);
  assert.equal(readFileSync(out, "utf8").startsWith(PROGRESS_MARKER), true);

  const checked = assertCheck(
    runProgress(["check", "--project", project]),
    0,
    "legacy progress check",
  );
  assert.deepEqual(Object.keys(checked), ["out", "revision", "current"]);
  assert.deepEqual(checked, {
    out,
    revision: written.revision,
    current: true,
  });
});

test("H5 an unmarked plan.html is refused and remains byte-identical", (t) => {
  const { root, project } = createProject(t, "pm-progress-html-h5-");
  const htmlDir = join(root, "delivery-html");
  mkdirSync(htmlDir);
  const planPath = join(htmlDir, "plan.html");
  const original = Buffer.from("human-owned plan page\n", "utf8");
  writeFileSync(planPath, original);

  assertFailure(
    runProgress(["write", "--project", project, "--html-dir", htmlDir]),
    "OUTPUT_EXISTS",
    "unmarked plan refusal",
  );
  assert.deepEqual(readFileSync(planPath), original);
});

test("H6 html-cli export and gantt retain their default output paths", (t) => {
  const { project } = createProject(t, "pm-progress-html-h6-");
  const planPath = join(project, ".pm", "plan.html");
  const ganttPath = join(project, ".pm", "gantt.html");

  const plan = assertSuccess(
    runHtml(["export", "--project", project]),
    "default html-cli export",
  );
  assert.equal(plan.out, planPath);
  assertMarker(planPath, PLAN_MARKER);

  const gantt = assertSuccess(
    runHtml(["gantt", "--project", project]),
    "default html-cli gantt",
  );
  assert.equal(gantt.out, ganttPath);
  assertMarker(ganttPath, GANTT_MARKER);
});
