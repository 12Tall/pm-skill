import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  CAPABILITIES,
  CONSENT,
  EFFECTS,
  ROLES,
} from "../src/capabilities.js";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const rolesCliPath = resolve(repositoryRoot, "src/roles-cli.js");
const mcpServerPath = resolve(repositoryRoot, "src/mcp-server.js");
const capabilityIdPattern = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
const externalEntryTools = new Set(["git", "gh", "tea", "glab"]);
const queryKeys = [
  "id",
  "role",
  "summary",
  "effect",
  "effectMeaning",
  "consent",
  "consentMeaning",
  "run",
  "help",
  "mcp",
  "doc",
];

function codePoints(value) {
  return Array.from(value).length;
}

function assertUnique(values, label) {
  assert.equal(new Set(values).size, values.length, `${label} must be unique`);
}

function assertPlainObject(value, label) {
  assert.equal(Object.getPrototypeOf(value), Object.prototype, `${label} must be plain`);
}

function cli(argv) {
  return spawnSync(process.execPath, [rolesCliPath, ...argv], {
    cwd: repositoryRoot,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function successfulJson(argv) {
  const result = cli(argv);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.endsWith("\n"));
  return JSON.parse(result.stdout);
}

function regularFile(relativePath) {
  assert.equal(typeof relativePath, "string");
  assert.ok(relativePath.length > 0);
  assert.equal(resolve(repositoryRoot, relativePath).startsWith(`${repositoryRoot}${sep}`), true);
  const path = resolve(repositoryRoot, relativePath);
  const inside = relative(repositoryRoot, path);
  assert.equal(inside.startsWith("..") || inside === "", false);
  assert.equal(statSync(path).isFile(), true, `${relativePath} must be a regular file`);
  return path;
}

const helpResults = new Map();
function helpFor(entryPath) {
  if (!helpResults.has(entryPath)) {
    helpResults.set(entryPath, spawnSync(process.execPath, [resolve(repositoryRoot, entryPath), "--help"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
    }));
  }
  return helpResults.get(entryPath);
}

function matchingEntryFiles() {
  const files = [];
  for (const name of readdirSync(resolve(repositoryRoot, "src"))) {
    if (name.endsWith("-cli.js")) files.push(`src/${name}`);
  }
  for (const name of readdirSync(resolve(repositoryRoot, "scripts"))) {
    if (name.endsWith(".js")) files.push(`scripts/${name}`);
  }
  for (const host of readdirSync(resolve(repositoryRoot, "hosts"))) {
    const hostPath = resolve(repositoryRoot, "hosts", host);
    if (!statSync(hostPath).isDirectory()) continue;
    for (const name of readdirSync(hostPath)) {
      if (name.endsWith(".js")) files.push(`hosts/${host}/${name}`);
    }
  }
  return files.sort();
}

function mcpToolNames() {
  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "capabilities-acceptance", version: "1" },
      },
    },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const result = spawnSync(process.execPath, [mcpServerPath, "--expose", "all"], {
    cwd: repositoryRoot,
    env: { ...process.env, PM_SKILL_USAGE_LOG: "0" },
    input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const initialized = responses.find((response) => response.id === 1);
  const listed = responses.find((response) => response.id === 2);
  assert.equal(initialized.error, undefined);
  assert.equal(listed.error, undefined);
  return listed.result.tools.slice(4).map((tool) => tool.name);
}

function countUnescapedPipes(line) {
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] !== "|") continue;
    let slashes = 0;
    for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 0) count += 1;
  }
  return count;
}

function assertMarkdownShape(markdown) {
  assert.ok(markdown.endsWith("\n"));
  const lines = markdown.trimEnd().split("\n");
  const pipes = countUnescapedPipes(lines[0]);
  for (const line of lines) assert.equal(countUnescapedPipes(line), pipes, line);
}

test("I1 role rows satisfy identity, text, and self-only constraints", () => {
  assertUnique(ROLES.map((role) => role.id), "role ids");
  for (const role of ROLES) {
    assert.equal(typeof role.title, "string");
    assert.ok(codePoints(role.title) > 0 && codePoints(role.title) <= 120);
    assert.equal(typeof role.when, "string");
    assert.ok(codePoints(role.when) > 0 && codePoints(role.when) <= 120);
    assert.equal(typeof role.selfOnly, "boolean");
  }
});

test("I2 capability ids are unique and conform to the registry syntax", () => {
  const ids = CAPABILITIES.map((capability) => capability.id);
  assertUnique(ids, "capability ids");
  for (const id of ids) assert.match(id, capabilityIdPattern);
});

test("I3 every capability role exists and every role has capabilities", () => {
  const roleIds = new Set(ROLES.map((role) => role.id));
  for (const capability of CAPABILITIES) assert.equal(roleIds.has(capability.role), true);
  for (const role of ROLES) {
    assert.ok(CAPABILITIES.some((capability) => capability.role === role.id), role.id);
  }
});

test("I4 summaries, effects, and consent values satisfy the registry", () => {
  for (const capability of CAPABILITIES) {
    assert.equal(typeof capability.summary, "string");
    assert.ok(codePoints(capability.summary) > 0 && codePoints(capability.summary) <= 120);
    assert.equal(Object.hasOwn(EFFECTS, capability.effect), true, capability.id);
    assert.equal(Object.hasOwn(CONSENT, capability.consent), true, capability.id);
  }
});

test("I5 entry paths and documentation are regular repository files", () => {
  for (const capability of CAPABILITIES) {
    if (capability.entry.path === null) {
      assert.equal(externalEntryTools.has(capability.entry.tool), true, capability.id);
    } else {
      assert.equal(Object.hasOwn(capability.entry, "tool"), false, capability.id);
      regularFile(capability.entry.path);
    }
    regularFile(capability.doc);
  }
});

test("I6 each help output covers all registered commands and argument text", () => {
  const byPath = new Map();
  for (const capability of CAPABILITIES) {
    if (capability.entry.path === null || capability.entry.args === null) continue;
    const rows = byPath.get(capability.entry.path) ?? [];
    rows.push(capability);
    byPath.set(capability.entry.path, rows);
  }
  for (const [entryPath, rows] of byPath) {
    const result = helpFor(entryPath);
    assert.equal(result.status, 0, `${entryPath}: ${result.stderr}`);
    for (const capability of rows) {
      assert.equal(result.stdout.includes(capability.entry.args), true, capability.id);
      if (capability.entry.command !== null) {
        assert.equal(result.stdout.includes(capability.entry.command), true, capability.id);
      }
    }
  }
});

test("I7 non-null MCP names exactly match the server tool catalog", () => {
  const registryNames = CAPABILITIES
    .map((capability) => capability.mcp)
    .filter((name) => name !== null);
  assertUnique(registryNames, "non-null MCP names");
  assert.deepEqual(new Set(registryNames), new Set(mcpToolNames()));
});

test("I8 executable entry files are represented or explicitly exempt", () => {
  const exemptions = new Set([
    "src/sqlite-cli.js",
    "src/roles-cli.js",
    "scripts/seed-project.js",
    "scripts/ci-fs-probe.js",
    "scripts/ci-triage.js",
    "scripts/release-reuse.js",
    "scripts/test-full.js",
    // 本仓库开发用的按改动选测与可移植性检查，不是技能能力。
    "scripts/test-affected.js",
    "scripts/test-portability.js",
    "scripts/label-rules.js",
  ]);
  const registered = new Set(CAPABILITIES.map((capability) => capability.entry.path));
  const missing = matchingEntryFiles().filter(
    (path) => !registered.has(path) && !exemptions.has(path),
  );
  assert.deepEqual(missing, []);
});

test("I9 structured help command keys are represented by registry rows", () => {
  const paths = new Set(
    CAPABILITIES
      .filter((capability) => capability.entry.path !== null && capability.entry.args !== null)
      .map((capability) => capability.entry.path),
  );
  for (const entryPath of paths) {
    const stdout = helpFor(entryPath).stdout.trim();
    let help;
    try {
      help = JSON.parse(stdout);
    } catch {
      continue;
    }
    const registered = new Set(
      CAPABILITIES
        .filter((capability) => capability.entry.path === entryPath)
        .map((capability) => capability.entry.command),
    );
    for (const field of ["commands", "command", "categories"]) {
      const catalog = help?.[field];
      if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) continue;
      for (const key of Object.keys(catalog)) {
        const firstWord = key.trim().split(/\s+/, 1)[0];
        assert.equal(registered.has(firstWord), true, `${entryPath}: ${field}.${key}`);
      }
    }
  }
});

test("I11 external entries belong to the git role and use git documentation", () => {
  for (const capability of CAPABILITIES) {
    if (capability.entry.path !== null) continue;
    assert.equal(capability.doc.startsWith("docs/git/"), true, capability.id);
    assert.equal(capability.role, "git", capability.id);
    assert.equal(new Set(["read", "file", "external"]).has(capability.effect), true, capability.id);
  }
});

test("C1 roles visibility, counts, order, and skill root match the registry", () => {
  const visible = successfulJson(["roles"]);
  const all = successfulJson(["roles", "--all"]);
  assert.equal(visible.skillRoot, repositoryRoot);
  assert.equal(all.skillRoot, repositoryRoot);
  assert.deepEqual(visible.roles.map((role) => role.id), ROLES.filter((role) => !role.selfOnly).map((role) => role.id));
  assert.deepEqual(all.roles.map((role) => role.id), ROLES.map((role) => role.id));
  assert.equal(visible.roles.some((role) => role.id === "evolve"), false);
  for (const role of all.roles) {
    assert.equal(role.capabilities, CAPABILITIES.filter((capability) => capability.role === role.id).length);
  }
});

test("C2 caps for pm preserve registry order and exact item keys", () => {
  const payload = successfulJson(["caps", "--role", "pm"]);
  const expected = CAPABILITIES.filter((capability) => capability.role === "pm");
  assert.deepEqual(payload.capabilities.map((capability) => capability.id), expected.map((capability) => capability.id));
  for (const capability of payload.capabilities) {
    assert.deepEqual(Object.keys(capability), ["id", "summary", "effect", "consent", "mcp"]);
  }
});

test("C3 self-only role capabilities are directly queryable", () => {
  const payload = successfulJson(["caps", "--role", "evolve"]);
  assert.equal(payload.role.id, "evolve");
  assert.deepEqual(payload.capabilities.map((capability) => capability.id), CAPABILITIES.filter((capability) => capability.role === "evolve").map((capability) => capability.id));
});

test("C4 plan.brief card resolves commands, meanings, MCP, and documentation", () => {
  const payload = successfulJson(["cap", "--id", "plan.brief"]);
  assert.deepEqual(Object.keys(payload), queryKeys);
  assert.equal(payload.run, `node ${repositoryRoot}/src/project-cli.js brief --project ROOT [--limit N] [--include-done]`);
  assert.equal(payload.help, `node ${repositoryRoot}/src/project-cli.js --help`);
  assert.equal(payload.mcp, "pm_brief");
  assert.equal(payload.effectMeaning, EFFECTS.read);
  assert.equal(statSync(payload.doc).isFile(), true);
});

test("C5 ux.catalog card has no trailing space for empty args", () => {
  const payload = successfulJson(["cap", "--id", "ux.catalog"]);
  assert.equal(payload.run, `node ${repositoryRoot}/src/ux-cli.js catalog`);
});

test("C6 null-args compaction card has no run or help command", () => {
  const payload = successfulJson(["cap", "--id", "compaction.guard-pi"]);
  assert.equal(payload.run, null);
  assert.equal(payload.help, null);
});

test("C7 improvement preview card preserves the registered arguments", () => {
  const payload = successfulJson(["cap", "--id", "improvement.preview"]);
  assert.equal(payload.run, `node ${repositoryRoot}/scripts/improvement-preview.js --input /absolute/input.json --format markdown`);
});

test("C8 all parser and query error classes use the CLI failure envelope", () => {
  const cases = [
    [],
    ["unknown"],
    ["caps"],
    ["caps", "--role", "unknown"],
    ["cap", "--id", "unknown"],
    ["roles", "--format", "json", "--format", "md"],
    ["caps", "--role", "pm", "--all"],
    ["caps", "--role"],
    ["roles", "positional"],
    ["roles", "--format", "xml"],
  ];
  for (const argv of cases) {
    const result = cli(argv);
    assert.equal(result.status, 1, argv.join(" "));
    assert.equal(result.stdout, "", argv.join(" "));
    const lines = result.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 1, argv.join(" "));
    assert.equal(JSON.parse(lines[0]).error.code, "INVALID_ARGUMENT", argv.join(" "));
  }
});

test("C9 secret-looking option values never appear in structured errors", () => {
  for (const argv of [
    ["caps", "--role", "zzSECRETzz"],
    ["cap", "--id", "zzSECRETzz"],
  ]) {
    const result = cli(argv);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes("zzSECRETzz"), false);
    const lines = result.stderr.trimEnd().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).error.code, "INVALID_ARGUMENT");
  }
});

test("C10 Markdown headers, escaping, and table pipe counts are exact", () => {
  const roles = cli(["roles", "--format", "md"]);
  assert.equal(roles.status, 0, roles.stderr);
  assert.equal(roles.stderr, "");
  assert.equal(roles.stdout.split("\n", 1)[0], "| 角色 | 名称 | 何时用 | 能力数 |");
  assertMarkdownShape(roles.stdout);

  const card = cli(["cap", "--id", "headless.run", "--format", "md"]);
  assert.equal(card.status, 0, card.stderr);
  assert.equal(card.stderr, "");
  assert.equal(card.stdout.includes("read-only\\|write"), true);
  assertMarkdownShape(card.stdout);
});

test("C11 standalone help returns the documented JSON shape", () => {
  for (const argument of ["--help", "help"]) {
    const payload = successfulJson([argument]);
    assert.deepEqual(Object.keys(payload), ["usage", "commands"]);
  }
});

test("C12 query results are fresh plain objects insulated from mutation", async () => {
  const query = await import("../src/capability-query.js");

  const rolesFirst = query.listRoles({ all: true });
  assertPlainObject(rolesFirst, "roles payload");
  rolesFirst.roles[0].title = "mutated";
  rolesFirst.roles.push({ id: "mutated" });
  rolesFirst.effects.read = "mutated";
  const rolesSecond = query.listRoles({ all: true });
  assert.equal(rolesSecond.roles[0].title, ROLES[0].title);
  assert.deepEqual(rolesSecond.roles.map((role) => role.id), ROLES.map((role) => role.id));
  assert.equal(rolesSecond.effects.read, EFFECTS.read);

  const capsFirst = query.listCapabilities("pm");
  assertPlainObject(capsFirst, "capabilities payload");
  capsFirst.role.title = "mutated";
  capsFirst.capabilities[0].summary = "mutated";
  capsFirst.capabilities.length = 0;
  const capsSecond = query.listCapabilities("pm");
  assert.equal(capsSecond.role.title, ROLES.find((role) => role.id === "pm").title);
  assert.equal(capsSecond.capabilities[0].summary, CAPABILITIES.find((capability) => capability.role === "pm").summary);
  assert.equal(capsSecond.capabilities.length, CAPABILITIES.filter((capability) => capability.role === "pm").length);

  const cardFirst = query.describeCapability("plan.brief");
  assertPlainObject(cardFirst, "capability card");
  cardFirst.summary = "mutated";
  const cardSecond = query.describeCapability("plan.brief");
  assert.equal(cardSecond.summary, CAPABILITIES.find((capability) => capability.id === "plan.brief").summary);
});

// I10 (added by the main agent after review round 1): a printed `run`
// command must carry every required option of at least one help variant.
function helpVariants(stdout, command) {
  let help;
  try {
    help = JSON.parse(stdout);
  } catch {
    help = null;
  }
  const variants = [];
  const pushAll = (value) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string") variants.push(...item.split("\n"));
    }
  };
  if (help !== null && typeof help === "object") {
    for (const field of ["commands", "command"]) {
      const catalog = help[field];
      if (catalog === null || typeof catalog !== "object" || Array.isArray(catalog)) continue;
      for (const [key, value] of Object.entries(catalog)) {
        if (command !== null && key.trim().split(/\s+/, 1)[0] === command) {
          pushAll(value);
          // Keys such as "dependencies --stored" carry options of their own.
          const extra = key.trim().split(/\s+/).slice(1).join(" ");
          if (extra) variants.push(...(Array.isArray(value) ? value : [value]).map((v) => `${extra} ${v}`));
        }
      }
    }
    if (variants.length === 0) {
      const usage = [];
      for (const item of Array.isArray(help.usage) ? help.usage : [help.usage]) {
        if (typeof item === "string") usage.push(...item.split("\n"));
      }
      variants.push(...usage.filter((line) => usageLineMatches(line, command)));
    }
  } else {
    variants.push(...stdout.split("\n").filter((line) => usageLineMatches(line, command)));
  }
  return variants;
}

// A usage line names the entry file ("node path.js ..."); with a command it
// must also name that command as a word, e.g. "<inventory|handoff>" or " plan ".
function usageLineMatches(line, command) {
  if (!/(^|\s)node\s+\S+\.js(\s|$)/.test(line)) return false;
  if (command === null) return true;
  const escaped = command.replace(/[-]/g, "\\-");
  return new RegExp(`(^|[\\s<|])${escaped}([\\s>|]|$)`).test(line);
}

function requiredOptions(variant) {
  let text = variant;
  let previous;
  do {
    previous = text;
    text = text.replace(/\[[^\[\]]*\]/g, " ");
  } while (text !== previous);
  return [...new Set(text.match(/--[a-z][a-z0-9-]*/g) ?? [])].filter((option) => option !== "--help");
}

test("I10 every run command carries all required options of some help variant", () => {
  const failures = [];
  for (const capability of CAPABILITIES) {
    const { path, command, args } = capability.entry;
    if (path === null || args === null) continue;
    const variants = helpVariants(helpFor(path).stdout, command);
    if (variants.length === 0) {
      failures.push(`${capability.id}: no help variant found`);
      continue;
    }
    const given = new Set(args.match(/--[a-z][a-z0-9-]*/g) ?? []);
    const satisfied = variants.some((variant) => requiredOptions(variant).every((option) => given.has(option)));
    if (!satisfied) {
      failures.push(`${capability.id}: missing ${requiredOptions(variants[0]).filter((o) => !given.has(o)).join(" ")}`);
    }
  }
  assert.deepEqual(failures, []);
});
