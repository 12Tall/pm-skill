import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  SKILL_ROOT,
  describeCapability,
  listCapabilities,
  listRoles,
} from "../src/capability-query.js";
import { run } from "../src/roles-cli.js";

const cli = new URL("../src/roles-cli.js", import.meta.url);

function spawn(args) {
  return spawnSync(process.execPath, [fileURLToPath(cli), ...args], { encoding: "utf8" });
}

test("roles returns JSON payload and Markdown", async () => {
  const payload = await run(["roles"]);
  assert.equal(payload.skillRoot, SKILL_ROOT);
  assert.equal(payload.roles.some(({ id }) => id === "evolve"), false);
  assert.match(await run(["roles", "--all", "--format", "md"]),
    /^\| 角色 \| 名称 \| 何时用 \| 能力数 \|\n/);
});

test("caps returns JSON payload and Markdown", async () => {
  const payload = await run(["caps", "--role", "pm"]);
  assert.equal(payload.role.id, "pm");
  assert.deepEqual(Object.keys(payload.capabilities[0]),
    ["id", "summary", "effect", "consent", "mcp"]);
  assert.match(await run(["caps", "--role", "evolve", "--format", "md"]),
    /^\| 能力 \| 摘要 \| 作用 \| 同意 \| MCP \|\n/);
});

test("cap returns JSON payload and Markdown with escaped pipes", async () => {
  const payload = await run(["cap", "--id", "plan.brief"]);
  assert.equal(payload.mcp, "pm_brief");
  assert.equal(payload.run,
    `node ${SKILL_ROOT}/src/project-cli.js brief --project ROOT [--limit N] [--include-done]`);
  const markdown = await run(["cap", "--id", "headless.run", "--format", "md"]);
  assert.match(markdown, /read-only\\\|write/);
});

test("null and empty args produce the specified cards", () => {
  const guard = describeCapability("compaction.guard-pi");
  assert.equal(guard.run, null);
  assert.equal(guard.help, null);
  assert.equal(describeCapability("ux.catalog").run,
    `node ${SKILL_ROOT}/src/ux-cli.js catalog`);
});

test("external capability card uses the registered tool command", () => {
  assert.equal(describeCapability("gh.pr-checks").run,
    "gh pr checks PR -R OWNER/REPO --json name,state,bucket,link");
});

test("query results are fresh", () => {
  const first = listRoles({ all: true });
  first.roles[0].title = "changed";
  first.effects.read = "changed";
  assert.notEqual(listRoles({ all: true }).roles[0].title, "changed");
  assert.notEqual(listRoles().effects.read, "changed");

  const caps = listCapabilities("pm");
  caps.role.title = "changed";
  caps.capabilities[0].summary = "changed";
  assert.notEqual(listCapabilities("pm").role.title, "changed");
  assert.notEqual(listCapabilities("pm").capabilities[0].summary, "changed");
});

test("help prints JSON and exits zero", () => {
  const result = spawn(["--help"]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["usage", "commands"]);
});

test("CLI rejects each parsing and query error class without leaking values", () => {
  const cases = [
    [],
    ["secret-command"],
    ["caps"],
    ["caps", "--role", "zzSECRETzz"],
    ["cap", "--id", "zzSECRETzz"],
    ["roles", "--format", "json", "--format", "md"],
    ["caps", "--all", "--role", "pm"],
    ["caps", "--role"],
    ["roles", "extra"],
    ["roles", "--format", "xml"],
  ];
  for (const args of cases) {
    const result = spawn(args);
    assert.equal(result.status, 1, args.join(" "));
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, "INVALID_ARGUMENT");
    assert.doesNotMatch(result.stderr, /zzSECRETzz|secret-command/);
  }
});
