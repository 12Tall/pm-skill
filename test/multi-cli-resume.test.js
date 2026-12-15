import test from "node:test";
import assert from "node:assert";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectStore } from "../src/project-store.js";
import { projectResume } from "../src/project-resume.js";

test("multiple CLI instances resume identical state from the same project DB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-multi-cli-"));
  ProjectStore.initialize(dir, { name: "Multi CLI", objective: "Consistency test" });

  const resumeA = projectResume(dir);
  const resumeB = projectResume(dir);

  assert.equal(resumeA.project.id, resumeB.project.id);
  assert.equal(resumeA.project.name, resumeB.project.name);
  assert.deepEqual(resumeA.brief.counts, resumeB.brief.counts);
});
