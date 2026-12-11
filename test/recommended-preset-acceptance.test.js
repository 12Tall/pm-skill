import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateConfig } from "../src/runtime-config.js";
import { RuntimeStore } from "../src/store.js";
import { recommendedTaskModels, selectTaskModel } from "../src/task-models.js";

const CLI = new URL("../src/cli.js", import.meta.url);
const KINDS = ["understand", "design", "plan", "write", "test", "review", "conclude", "confirm"];
const role = { provider: "openai-codex", model: "gpt-5.6-sol" };

function cli(args) {
  return execFileSync(process.execPath, [fileURLToPath(CLI), ...args], { encoding: "utf8" });
}

function cliResult(args) {
  return spawnSync(process.execPath, [fileURLToPath(CLI), ...args], { encoding: "utf8" });
}

function temporaryDatabase(t) {
  const directory = mkdtempSync(join(tmpdir(), "recommended-preset-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "runtime.sqlite");
}

function confirmConfig(db, config) {
  const store = new RuntimeStore(db);
  try {
    const pending = store.propose(config);
    return store.confirm({ revision: pending.revision, actor: "acceptance-test", evidence: "black-box acceptance" });
  } finally {
    store.close();
  }
}

function recommendedConfig(hosts = ["*"]) {
  return {
    schemaVersion: 3,
    hosts,
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels: recommendedTaskModels(),
    evolution: null,
  };
}

function legacyConfig(schemaVersion, host = "*") {
  const config = {
    schemaVersion,
    host,
    dispatchMode: "host",
    scheduler: role,
    implementer: role,
    tester: role,
    compaction: { threshold: 0.7, capability: "unknown" },
  };
  if (schemaVersion === 2) {
    config.taskModels = Object.fromEntries(KINDS.map((kind) => [kind, { via: "pi", ...role, effort: "medium" }]));
  }
  return config;
}

test("R1 recommended defaults produce the required valid v3 envelope", () => {
  const config = JSON.parse(cli(["defaults", "--host", "anything", "--preset", "recommended"]));
  assert.deepEqual(config.hosts, ["*"]);
  assert.deepEqual(config.agents, {});
  assert.equal(config.evolution, null);
  assert.deepEqual(config.compaction, { threshold: 0.7, capability: "unknown" });
  assert.deepEqual(validateConfig(config), config);
});

test("R2 recommended task models use host only for high-effort reasoning and pi for execution", () => {
  const models = JSON.parse(cli(["defaults", "--host", "ignored", "--preset", "recommended"])).taskModels;
  const host = { via: "host", provider: null, model: null, effort: "high" };
  const sol = { via: "pi", provider: "openai-codex", model: "gpt-5.6-sol", effort: "medium" };
  for (const kind of ["understand", "design", "plan", "confirm"]) assert.deepEqual(models[kind], host);
  for (const kind of ["write", "test", "conclude"]) assert.deepEqual(models[kind], sol);
  assert.deepEqual(models.review, { ...sol, model: "gpt-6-astra" });
});

test("R3 preset accepts exactly team/current/recommended and defaults to team", () => {
  const omitted = JSON.parse(cli(["defaults", "--host", "h"]));
  const team = JSON.parse(cli(["defaults", "--host", "h", "--preset", "team"]));
  assert.deepEqual(omitted, team);
  for (const preset of ["team", "current", "recommended"]) assert.doesNotThrow(() => cli(["defaults", "--host", "h", "--preset", preset]));
  const invalid = cliResult(["defaults", "--host", "h", "--preset", "other"]);
  assert.notEqual(invalid.status, 0);
  assert.equal(JSON.parse(invalid.stderr).error.code, "INVALID_ARGUMENT");
});

test("R4 wildcard host, after trimming, must be the sole v3 host", () => {
  assert.throws(() => validateConfig(recommendedConfig(["alpha", "  *  "])), (error) => error.code === "INVALID_CONFIG");
  assert.deepEqual(validateConfig(recommendedConfig(["  *  "])).hosts, ["*"]);
});

test("R5 confirmed v3 wildcard permits any non-empty host while literal lists still reject outsiders", (t) => {
  const wildcardDb = temporaryDatabase(t);
  const wildcard = confirmConfig(wildcardDb, recommendedConfig());
  assert.equal(cliResult(["check", "--db", wildcardDb, "--host", "arbitrary", "--revision", String(wildcard.revision)]).status, 0);
  assert.equal(cliResult(["model", "--db", wildcardDb, "--host", "another", "--revision", String(wildcard.revision), "--kind", "write"]).status, 0);

  const literalDb = temporaryDatabase(t);
  const literal = confirmConfig(literalDb, recommendedConfig(["listed"]));
  const rejected = cliResult(["check", "--db", literalDb, "--host", "outsider", "--revision", String(literal.revision)]);
  assert.notEqual(rejected.status, 0);
  assert.equal(JSON.parse(rejected.stderr).error.code, "HOST_MISMATCH");
});

test("R6 v3 host routing accepts all efforts with both model fields null, but not one null", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const config = recommendedConfig(["h"]);
    config.taskModels.write = { via: "host", provider: null, model: null, effort };
    assert.doesNotThrow(() => validateConfig(config));
  }
  for (const entry of [
    { via: "host", provider: null, model: "m", effort: "high" },
    { via: "host", provider: "p", model: null, effort: "high" },
  ]) {
    const config = recommendedConfig(["h"]);
    config.taskModels.write = entry;
    assert.throws(() => validateConfig(config), (error) => error.code === "INVALID_CONFIG");
  }
  const allNull = recommendedConfig(["h"]);
  allNull.taskModels.write = { via: "host", provider: null, model: null, effort: null };
  assert.doesNotThrow(() => validateConfig(allNull));
});

test("R7 v1/v2 remain valid and v2 rejects host routing with effort only", () => {
  assert.doesNotThrow(() => validateConfig(legacyConfig(1, "legacy")));
  assert.doesNotThrow(() => validateConfig(legacyConfig(2, "legacy")));
  const v2 = legacyConfig(2, "legacy");
  v2.taskModels.write = { via: "host", provider: null, model: null, effort: "high" };
  assert.throws(() => validateConfig(v2), (error) => error.code === "INVALID_CONFIG");
});

test("R8 selectTaskModel preserves v3 host routing fields and revision", () => {
  const profile = {
    revision: 17,
    state: "confirmed",
    config: recommendedConfig(),
    confirmedBy: "acceptance-test",
    confirmationEvidence: "black-box acceptance",
  };
  assert.deepEqual(selectTaskModel(profile, "understand"), {
    kind: "understand", via: "host", provider: null, model: null, effort: "high", revision: 17,
  });
});

test("R9 wildcard semantics do not apply to literal v1/v2 host values", (t) => {
  for (const version of [1, 2]) {
    const db = temporaryDatabase(t);
    const profile = confirmConfig(db, legacyConfig(version));
    assert.equal(cliResult(["check", "--db", db, "--host", "*", "--revision", String(profile.revision)]).status, 0);
    const other = cliResult(["check", "--db", db, "--host", "not-star", "--revision", String(profile.revision)]);
    assert.notEqual(other.status, 0);
    assert.equal(JSON.parse(other.stderr).error.code, "HOST_MISMATCH");
  }
});
