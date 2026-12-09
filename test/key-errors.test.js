import assert from "node:assert/strict";
import test from "node:test";
import { invalidKeysMessage } from "../src/key-errors.js";

test("names missing, required and optional keys from code-defined lists only", () => {
  assert.equal(
    invalidKeysMessage("batch", ["expectedRevision", "actor", "reason", "operations"], [
      "expectedRevision",
      "actor",
      "reason",
      "changes",
    ]),
    "batch has invalid keys; unexpected: 1; missing: changes; required: expectedRevision, actor, reason, changes",
  );
  assert.equal(
    invalidKeysMessage("job", ["name", "extra"], ["name"], ["cwd", "writes"]),
    "job has invalid keys; unexpected: 1; required: name; optional: cwd, writes",
  );
  assert.equal(
    invalidKeysMessage("options", ["extra"], [], ["limit"]),
    "options has invalid keys; unexpected: 1; optional: limit",
  );
});

test("never echoes input keys and counts symbol keys as unexpected", () => {
  const secret = "sk-key-do-not-echo";
  const message = invalidKeysMessage("value", [secret, Symbol(secret), "a"], ["a"]);
  assert.equal(message, "value has invalid keys; unexpected: 2; required: a");
  assert.equal(message.includes(secret), false);
});

test("keeps the bare message when the key names are not the problem", () => {
  assert.equal(invalidKeysMessage("value", ["a"], ["a"]), "value has invalid keys");
  assert.equal(invalidKeysMessage("value", [], [], ["a"]), "value has invalid keys");
});

test("run config errors name the missing and required keys", async () => {
  const { validateConfig } = await import("../src/runtime-config.js");
  const config = () => ({
    schemaVersion: 3,
    hosts: ["claude-code"],
    compaction: { threshold: 0.7, capability: "unknown" },
    agents: {},
    taskModels: Object.fromEntries(
      ["understand", "design", "plan", "write", "test", "review", "conclude", "confirm"].map(
        (kind) => [kind, { via: "host", provider: null, model: null, effort: null }],
      ),
    ),
    evolution: null,
  });
  assert.doesNotThrow(() => validateConfig(config()));
  const withoutEffort = config();
  delete withoutEffort.taskModels.write.effort;
  assert.throws(() => validateConfig(withoutEffort), {
    code: "INVALID_CONFIG",
    message:
      "taskModels.write has invalid keys; missing: effort; required: via, provider, model, effort",
  });
  assert.throws(() => validateConfig({ ...config(), "sk-do-not-echo": 1 }), (error) => {
    assert.equal(error.code, "INVALID_CONFIG");
    assert.equal(
      error.message,
      "config has invalid keys; unexpected: 1; required: schemaVersion, hosts, compaction, agents, taskModels, evolution",
    );
    return true;
  });
});
