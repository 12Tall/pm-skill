import test from "node:test";
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectStore } from "../src/project-store.js";
import { projectResume } from "../src/project-resume.js";

test("projectResume returns structured summary without modifying state", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-resume-"));
  ProjectStore.initialize(dir, { name: "Resume Test", objective: "Test resume" });

  const resumed = projectResume(dir);
  assert.equal(resumed.project.name, "Resume Test");
  assert.equal(resumed.brief.counts.nodesByState.done, 0);
});
