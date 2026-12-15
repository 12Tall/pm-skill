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
});
