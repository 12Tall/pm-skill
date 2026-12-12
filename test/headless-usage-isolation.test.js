import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const exempt = new Set([
  "headless-run-log.test.js",
  "headless-run-log-acceptance.test.js",
]);

test("tests that invoke the headless CLI isolate usage logging", () => {
  const cliName = ["headless", "-cli"].join("");
  const failures = [];
  for (const name of readdirSync(join(root, "test")).sort()) {
    if (!name.endsWith(".test.js") || exempt.has(name)) continue;
    const text = readFileSync(join(root, "test", name), "utf8");
    if (!text.includes(cliName)) continue;
    if (!text.includes("PM_SKILL_USAGE_LOG") && !text.includes("usageLog")) {
      failures.push(name);
    }
  }
  assert.deepEqual(failures, []);
});
