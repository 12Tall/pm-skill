import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ProjectStore, projectDatabasePath } from "../src/project-store.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/progress-cli.js", import.meta.url));
const PLAN_MARKER = "<!-- pm-skill:plan-html v1 -->";
const GANTT_MARKER = "<!-- pm-skill:gantt-html v1 -->";

function temporaryProject(t) {
  const root = mkdtempSync(join(tmpdir(), "pm-progress-html-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "project");
  mkdirSync(project);
  ProjectStore.initialize(project, {
    name: "Progress HTML fixture",
    objective: "Generate public delivery pages",
  });
  const store = new ProjectStore(project);
  try {
    store.apply({
      expectedRevision: 1,
      actor: "progress-html-writer-test",
      reason: "create a deterministic fixture",
      changes: [
        {
          op: "node.add",
          id: "PUBLIC-ROOT",
          title: "PUBLIC-TITLE-MARKER",
          description: "PRIVATE-DESCRIPTION-MARKER",
          acceptance: "PRIVATE-ACCEPTANCE-MARKER",
          evidence: "PRIVATE-EVIDENCE-MARKER",
        },
      ],
    });
  } finally {
    store.close();
  }
  const db = new DatabaseSync(projectDatabasePath(project));
  try {
    db.prepare("UPDATE pm_project_meta SET updated_at = ? WHERE id = 1").run(
      "2026-12-12T12:34:56.000Z",
    );
    db.prepare("UPDATE pm_project_history SET created_at = ? WHERE revision = 2").run(
      "2026-12-12T12:34:56.000Z",
    );
  } finally {
    db.close();
  }
  return { root, project };
}

function runCli(args, cwd = repositoryRoot) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function payload(result, status = 0) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function failure(result, code) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  const value = JSON.parse(result.stderr);
  assert.equal(value.error.code, code);
}

test("write creates deterministic public plan and Gantt pages and check tracks them", (t) => {
  const { root, project } = temporaryProject(t);
  const htmlDir = join(root, "delivery");
  const args = ["write", "--project", project, "--html-dir", htmlDir];

  const first = payload(runCli(args));
  assert.deepEqual(Object.keys(first), ["out", "revision", "changed", "bytes", "html"]);
  assert.equal(first.revision, 2);
  assert.equal(first.html.dir, htmlDir);
  assert.equal(first.html.plan.changed, true);
  assert.equal(first.html.gantt.changed, true);

  const planPath = join(htmlDir, "plan.html");
  const ganttPath = join(htmlDir, "gantt.html");
  const plan = readFileSync(planPath);
  const gantt = readFileSync(ganttPath);
  assert.ok(plan.includes(Buffer.from(PLAN_MARKER)));
  assert.ok(gantt.includes(Buffer.from(GANTT_MARKER)));
  assert.ok(plan.includes(Buffer.from("PUBLIC-TITLE-MARKER")));
  for (const secret of [
    "PRIVATE-DESCRIPTION-MARKER",
    "PRIVATE-ACCEPTANCE-MARKER",
    "PRIVATE-EVIDENCE-MARKER",
  ]) {
    assert.equal(plan.includes(Buffer.from(secret)), false, `plan leaked ${secret}`);
  }
  assert.equal(first.html.plan.bytes, plan.length);
  assert.equal(first.html.gantt.bytes, gantt.length);
  const planStat = statSync(planPath);
  const ganttStat = statSync(ganttPath);

  const second = payload(runCli(args));
  assert.equal(second.changed, false);
  assert.equal(second.html.plan.changed, false);
  assert.equal(second.html.gantt.changed, false);
  assert.deepEqual(readFileSync(planPath), plan);
  assert.deepEqual(readFileSync(ganttPath), gantt);
  assert.equal(statSync(planPath).ino, planStat.ino);
  assert.equal(statSync(ganttPath).ino, ganttStat.ino);

  writeFileSync(ganttPath, Buffer.concat([gantt, Buffer.from("stale")]));
  const stale = payload(
    runCli(["check", "--project", project, "--html-dir", htmlDir]),
    2,
  );
  assert.deepEqual(stale.html, { plan: true, gantt: false });
  assert.equal(stale.current, false);

  payload(runCli(args));
  const current = payload(
    runCli(["check", "--project", project, "--html-dir", htmlDir]),
  );
  assert.deepEqual(current.html, { plan: true, gantt: true });
  assert.equal(current.current, true);
});

test("without --html-dir output shape and progress bytes stay unchanged", (t) => {
  const { project } = temporaryProject(t);
  const written = payload(runCli(["write", "--project", project]));
  assert.deepEqual(Object.keys(written), ["out", "revision", "changed", "bytes"]);
  const progress = readFileSync(written.out);

  const checked = payload(runCli(["check", "--project", project]));
  assert.deepEqual(Object.keys(checked), ["out", "revision", "current"]);
  assert.equal(checked.current, true);
  assert.deepEqual(readFileSync(written.out), progress);
});

test("an unmarked plan page is refused and remains unchanged", (t) => {
  const { root, project } = temporaryProject(t);
  const htmlDir = join(root, "delivery");
  mkdirSync(htmlDir);
  const planPath = join(htmlDir, "plan.html");
  const original = Buffer.from("human-owned page\n");
  writeFileSync(planPath, original);

  failure(
    runCli(["write", "--project", project, "--html-dir", htmlDir]),
    "OUTPUT_EXISTS",
  );
  assert.deepEqual(readFileSync(planPath), original);
  assert.equal(existsSync(join(htmlDir, "gantt.html")), false);
});

test("help appends --html-dir to the previous write and check usage", () => {
  const help = payload(runCli(["--help"]));
  assert.ok(
    help.usage.includes(
      "node src/progress-cli.js write --project ROOT [--out FILE] [--html-dir DIR]",
    ),
  );
  assert.ok(
    help.usage.includes(
      "node src/progress-cli.js check --project ROOT [--out FILE] [--html-dir DIR]",
    ),
  );
});
