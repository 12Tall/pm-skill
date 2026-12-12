import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ProjectStore } from "../src/project-store.js";

const cliPath = fileURLToPath(new URL("../src/progress-cli.js", import.meta.url));

function temporaryProject(t) {
  const project = mkdtempSync(join(tmpdir(), "pm-progress-show-"));
  t.after(() => rmSync(project, { recursive: true, force: true, maxRetries: 5 }));
  ProjectStore.initialize(project, { name: "Demo", objective: "Show progress" });
  const store = new ProjectStore(project);
  store.apply({
    expectedRevision: 1,
    actor: "planner",
    reason: "seed",
    changes: [
      { op: "input.add", id: "U-1", kind: "user", text: "plan", source: "test" },
      { op: "node.add", id: "ROOT", title: "Root", inputId: "U-1" },
      {
        op: "node.add",
        id: "DONE",
        title: "Finished leaf",
        parentId: "ROOT",
        state: "done",
        acceptance: "works",
        evidence: "test passed",
        inputId: "U-1",
      },
      { op: "node.add", id: "OPEN", title: "Open leaf", parentId: "ROOT", inputId: "U-1" },
    ],
  });
  store.close();
  return project;
}

function cli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", timeout: 20000 });
}

test("show prints the live summary and unfinished tasks of PROGRESS.md without writing files", (t) => {
  const project = temporaryProject(t);
  const before = readdirSync(project).sort();

  const shown = cli(["show", "--project", project]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stderr, "");
  assert.deepEqual(readdirSync(project).sort(), before);
  assert.equal(existsSync(join(project, "PROGRESS.md")), false);

  const written = cli(["write", "--project", project]);
  assert.equal(written.status, 0, written.stderr);
  const file = cli(["check", "--project", project]);
  assert.equal(file.status, 0, file.stderr);
  const contents = spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))", join(project, "PROGRESS.md")], { encoding: "utf8" }).stdout;

  const fileBody = contents.slice(contents.indexOf("# 进度"), contents.indexOf("\n## 全部任务") + 1);
  const summary = fileBody.split("\n").filter((line) => line.startsWith("| "));
  for (const line of summary) assert.ok(shown.stdout.includes(line), line);
  assert.match(shown.stdout, /^# 进度\n/);
  assert.match(shown.stdout, /\n## 没有百分比的原因\n/);
  assert.match(
    shown.stdout,
    /\| Root \| 缺已确认权重 \| 2 \| `workload\.propose`后由用户`workload\.confirm` \|/u,
  );
  assert.match(shown.stdout, /\n## 未完成\n/);
  assert.match(shown.stdout, /Open leaf/);
  assert.doesNotMatch(shown.stdout, /Finished leaf/);
  assert.doesNotMatch(shown.stdout, /## 全部任务/);
  assert.doesNotMatch(shown.stdout, /do not edit|不要手改/);
  assert.ok(shown.stdout.endsWith("\n"));
});

test("show rejects --out and reports errors as JSON on stderr", (t) => {
  const project = temporaryProject(t);
  const withOut = cli(["show", "--project", project, "--out", join(project, "X.md")]);
  assert.equal(withOut.status, 1);
  assert.equal(JSON.parse(withOut.stderr).error.code, "INVALID_ARGUMENT");
  assert.equal(existsSync(join(project, "X.md")), false);

  const missing = cli(["show", "--project", join(project, "nowhere")]);
  assert.equal(missing.status, 1);
  assert.equal(typeof JSON.parse(missing.stderr).error.code, "string");
  assert.equal(missing.stdout, "");

  const help = cli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(JSON.parse(help.stdout).commands.show, /^show --project ROOT$/);
});
