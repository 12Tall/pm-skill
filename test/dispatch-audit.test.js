import test from "node:test";
import assert from "node:assert";
import { validateDispatchVersion, recordDispatchUsage } from "../src/dispatch-audit.js";

test("validateDispatchVersion checks project revision consistency", () => {
  assert.equal(validateDispatchVersion(10, 10), true);
  assert.equal(validateDispatchVersion(11, 10), false);
  assert.equal(validateDispatchVersion(10, "10"), false);
  assert.equal(validateDispatchVersion(0, 0), false);
  assert.equal(validateDispatchVersion(-1, -1), false);
});

test("recordDispatchUsage adds timestamp to usage record", () => {
  const rec = recordDispatchUsage({ durationMs: 1200, tokens: 450 });
  assert.equal(typeof rec.recordedAt, "string");
  assert.equal(rec.durationMs, 1200);
});
