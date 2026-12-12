process.env.PM_SKILL_USAGE_LOG = "0";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { CAPABILITIES } from "../src/capabilities.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ROLES_CLI = join(ROOT, "src", "roles-cli.js");

function card(id) {
  const result = spawnSync(process.execPath, [ROLES_CLI, "cap", "--id", id], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// The run line must name its stdin input; run as written without it, the CLI waits forever.
const CASES = [
  { id: "git.checks-summary", input: "[]", status: 0, check: (r) => assert.equal(JSON.parse(r.stdout).verdict, "none") },
  { id: "git.merge-gate", input: "{}", status: 1, check: (r) => assert.equal(JSON.parse(r.stderr.trim()).error.code, "INVALID_ARGUMENT") },
];

for (const { id, input, status, check } of CASES) {
  test(`${id} card run names its stdin input and runs with it`, () => {
    const { entry } = CAPABILITIES.find((capability) => capability.id === id);
    const { run } = card(id);
    assert.match(entry.args, /^< [A-Z][A-Z0-9_]*$/, `args must be a stdin placeholder: ${entry.args}`);
    assert.ok(run.endsWith(` ${entry.command} ${entry.args}`), `run must end with the stdin placeholder: ${run}`);
    // Paths may contain spaces, so run the entry itself instead of splitting the run line.
    const result = spawnSync(process.execPath, [join(ROOT, entry.path), entry.command], {
      cwd: ROOT,
      encoding: "utf8",
      input,
      timeout: 30_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status, result.stderr);
    check(result);
  });
}
