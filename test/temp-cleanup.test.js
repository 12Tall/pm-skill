import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// A module-level setup failure must not leak the temp directory created just before it.
test("improvement-preview removes its temp root when receipt setup fails at load", (t) => {
  const isolatedTemp = mkdtempSync(join(tmpdir(), "pm-temp-cleanup-"));
  t.after(() => rmSync(isolatedTemp, { recursive: true, force: true }));
  const blocker = join(isolatedTemp, "receipts-is-a-file");
  writeFileSync(blocker, "x");

  const env = {
    ...process.env,
    TMPDIR: isolatedTemp,
    TMP: isolatedTemp,
    TEMP: isolatedTemp,
    PM_IMPROVEMENT_PREVIEW_RECEIPTS: blocker,
  };
  // Run as a standalone test process, not as a child reporting to this runner.
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", join("test", "improvement-preview.test.js")],
    {
      cwd: repositoryRoot,
      env,
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    },
  );
  assert.notEqual(result.status, 0, "setup with a file as receipt root must fail");
  const leaked = readdirSync(isolatedTemp).filter((name) => name.startsWith("improvement-preview-test-"));
  assert.deepEqual(leaked, []);
});
