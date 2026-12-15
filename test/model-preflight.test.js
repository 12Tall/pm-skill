import test from "node:test";
import assert from "node:assert";
import { validateModelPreflight } from "../src/model-preflight.js";

test("validateModelPreflight handles credentials and quota statuses", () => {
  const r1 = validateModelPreflight({ provider: "openai", model: "gpt-4", credentialConfigured: false });
  assert.equal(r1.status, "unauthenticated");

  const r2 = validateModelPreflight({ provider: "openai", model: "gpt-4", credentialConfigured: true, quotaStatus: "exhausted" });
  assert.equal(r2.status, "quota_exhausted");

  const r3 = validateModelPreflight({ provider: "openai", model: "gpt-4", credentialConfigured: true, quotaStatus: "ok" });
  assert.equal(r3.status, "ready");

  const r4 = validateModelPreflight({ provider: 1, model: {}, credentialConfigured: "false", quotaStatus: "ok" });
  assert.equal(r4.status, "invalid");

  const r5 = validateModelPreflight({ provider: "openai", model: "gpt-4", credentialConfigured: true, quotaStatus: "bogus" });
  assert.equal(r5.status, "invalid");

  const r6 = validateModelPreflight({ provider: "openai", model: "gpt-4", credentialConfigured: true, quotaStatus: "timeout" });
  assert.equal(r6.status, "timeout");
});
