import test from "node:test";
import assert from "node:assert";
import { checkExpertDispatch } from "../src/expert-dispatch.js";
import { expertRequestDigest } from "../src/expert-use.js";

test("checkExpertDispatch validates expert use via evaluateExpertUse", () => {
  const request = {
    contract: 'pm.expert-use', contractVersion: 1, role: 'ux-expert',
    requestId: 'REQ-1', requestRevision: 1,
    taskId: 'TASK-1', attemptId: 'ATT-1',
    source: { kind: 'verbatim', reference: 'user source', reconciled: true },
    requirementIds: ['R1'],
    goal: 'review ux', nonGoals: [],
    acceptance: 'accept', reason: 'reason', evidenceLimits: [],
    mode: 'design', depth: 'quick', platforms: ['Web'],
    model: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    scope: {
      revision: 1, complete: true, readResources: [],
      writeResources: ['synthetic:/output'], externalActions: [],
      outputResource: 'synthetic:/output', dataClass: 'synthetic', prohibitions: []
    },
    runtimeRef: {
      baseRevision: 1, host: 'pi',
      expertProfileId: 'PROF-1', expertProfileRevision: 1
    },
    modules: {
      catalogRevision: 1, contentBudgetUtf16: 40,
      entries: [
        ['UX-CORE', '1'], ['UX-EVIDENCE', '2'],
        ['UX-INTERACTION', '3'], ['UX-WEB', '4']
      ].map(([id, digit]) => ({
        id, version: '1', sha256: digit.repeat(64),
        utf16Units: 10, reason: `reason ${id}`
      }))
    },
    budget: {
      toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190,
      cleanupSeconds: 10, attemptLimit: 1
    },
    independence: { required: false, from: [] },
    requiredCapabilities: []
  };

  const digest = expertRequestDigest(request);

  const decision = {
    decisionId: 'DEC-1',
    choice: 'specified',
    binding: {
      requestId: 'REQ-1',
      requestRevision: 1,
      taskId: 'TASK-1',
      attemptId: 'ATT-1',
      requestDigest: digest
    },
    model: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
    source: { origin: 'user', kind: 'verbatim', reference: 'user source', reconciled: true },
    executionAllowed: true,
    evidence: 'evidence text',
    revoked: false
  };

  const environment = {
    need: 'needed',
    scopeVerified: true,
    conflict: 'none',
    runtime: { revision: 1, state: 'confirmed', host: 'pi', evidence: 'ev' },
    profile: {
      contract: 'pm.expert-profile', contractVersion: 1, role: 'ux-expert',
      id: 'PROF-1', revision: 1, state: 'confirmed', host: 'pi',
      provider: 'anthropic', model: 'claude-sonnet-5-5', evidence: 'ev'
    },
    modelAvailability: { availability: 'supported', verification: 'passed', evidence: 'ev' },
    capabilities: ['expert.dispatch', 'expert.observe', 'expert.modules'].map(name => ({
      name, availability: 'supported', verification: 'passed', evidence: 'ev'
    })),
    independence: { prepared: true, evidence: 'ev' },
    execution: { binding: { requestId: 'REQ-1', requestRevision: 1, taskId: 'TASK-1', attemptId: 'ATT-1', requestDigest: digest }, state: 'unused' },
    catalog: { revision: 1, entries: request.modules.entries.map(e => ({ id: e.id, version: e.version, sha256: e.sha256, utf16Units: e.utf16Units })) }
  };

  const result = checkExpertDispatch(request, decision, environment);
  assert.equal(result.eligible, true);
  assert.equal(result.role, 'ux-expert');

  const denied = checkExpertDispatch(request, { ...decision, executionAllowed: false }, environment);
  assert.equal(denied.eligible, false);
  assert.ok(Array.isArray(denied.reasons));
});
