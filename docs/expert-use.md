# UX expert-use pure-data protocol

`src/expert-use.js` implements the four synchronous APIs frozen by [`docs/tasks/012-expert-use-protocol.md`](tasks/012-expert-use-protocol.md):

```js
validateExpertRequest(value)
expertRequestDigest(request)
assessExpertModules(request, catalog)
evaluateExpertUse(request, decision, environment)
```

Command-line entry: [`src/preflight-cli.js expert`](preflight.md) (reads one JSON file, no expert or model call).

The module is host-independent JavaScript ESM. It uses only `node:crypto` for SHA-256 and performs no I/O.

## Request shape

A request is a closed object identified by:

- `contract: 'pm.expert-use'`, `contractVersion: 1`, `role: 'ux-expert'`;
- request/task/attempt IDs and a positive request revision;
- a declared source, requirement IDs, goal, non-goals, acceptance, reason, and evidence limits;
- one of nine UX modes, `quick | standard | deep`, and one or more declared platforms;
- an explicitly supplied `{provider, model}`. There is no automatic model default;
- a complete bounded scope: declared read/write logical resources, external actions, output resource, data class, and prohibitions;
- runtime/profile revision references;
- a module metadata selection and UTF-16 content budget;
- tool/task/cleanup limits and `attemptLimit: 1`;
- an independence declaration and required capability names.

All documented keys are required and unknown keys are rejected. IDs, resources, versions, text, numbers, arrays, descriptors, nesting, node count, and total string size are bounded. Inputs may use ordinary or null-prototype objects and frozen data, but may not contain accessors, symbols, nonenumerable business fields, sparse/extended arrays, cycles, unsupported prototypes, or invalid scalar values. Getters are not invoked. Invalid input throws an `Error` with:

```js
error.code === 'INVALID_ARGUMENT'
```

No defaults, coercion, Unicode normalization, or case folding are performed. Outputs are detached ordinary data.

## Request digest

`expertRequestDigest` validates the complete request, recursively sorts object keys using JavaScript's default string ordering, preserves array order, serializes without whitespace, encodes as UTF-8, and returns a lowercase SHA-256 hex digest.

The digest binds every request field, including model, scope, permissions, module order, budgets, and evidence declarations. It is not a user signature, authorization token, execution token, or proof that module body bytes match declared hashes.

## Module assessment

`assessExpertModules(request, catalog)` compares declared module metadata and returns either:

- `consistent_by_declaration`, or
- `blocked` with sorted exhaustive reason codes.

Every selection requires `UX-CORE`, `UX-EVIDENCE`, the mode module, and each selected platform's platform module. The evaluator also detects stale catalogs, missing/changed metadata, unrelated platform modules, undeclared automation permission, and content-budget excess.

`selectedIds` describes requested IDs only. `declaredUtf16Units` is the sum of request declarations, including missing or changed entries. Catalog extras are not selected. `quick` does not remove required modules and `deep` does not add modules automatically.

A metadata-consistent result does **not** mean files were found, content was loaded, real hashes were checked, permissions were authenticated, aliases/TOCTOU were handled, or the module set was proven minimal.

## Decision and environment

A decision is `null` or a closed declaration containing a binding to the request IDs/revision/digest, a choice, source, optional evidence, revocation flag, and execution permission.

- `specified` and `confirmed` are treated equally by this v1 gate. Both require an explicit model matching the request. They may still set `executionAllowed: false`.
- `declined` and `deferred` require `model: null` and `executionAllowed: false`.
- A positive declaration must have a reconciled, verbatim user source to avoid `USER_SOURCE_UNVERIFIED`.
- Summary-only decision data is not promoted to verified user permission by the library.
- Any binding mismatch produces `USER_DECISION_STALE`; changing a permission-bearing request field changes the digest.

The environment declares need, scope verification, conflicts, runtime/profile snapshots, model availability, capabilities, independence preparation, an execution snapshot, and a catalog. Evidence strings and all `supported`, `passed`, `confirmed`, `prepared`, or `unused` values are caller declarations—not independently verified facts.

## Eligibility evaluation

`evaluateExpertUse` validates the request, decision, and complete environment even when the expert is not needed or the decision is missing. It returns:

```text
eligible_by_declaration
not_eligible
```

It gathers all applicable sorted reasons for need, source reconciliation, scope, conflicts, user decision/refusal/staleness/revocation, runtime/profile/model mismatches, capability declarations, independence preparation, execution availability, and module planning.

Fixed capabilities are `expert.dispatch`, `expert.observe`, and `expert.modules`; independence additionally requires `expert.independent`. Request-specific capabilities are added to that set.

An eligible result means only that the supplied declarations are mutually consistent under this deterministic contract. It does not verify actual authorization, runtime configuration, model availability, profile identity, independent context isolation, evidence provenance, or a real expert result.

## Synthetic example

```js
import {
  expertRequestDigest,
  assessExpertModules,
  evaluateExpertUse
} from './src/expert-use.js';

// All values below are SYNTHETIC declarations, not real confirmations.
const request = {
  contract: 'pm.expert-use', contractVersion: 1, role: 'ux-expert',
  requestId: 'SYNTHETIC.REQUEST', requestRevision: 1,
  taskId: 'SYNTHETIC.TASK', attemptId: 'SYNTHETIC.ATTEMPT',
  source: { kind: 'verbatim', reference: 'SYNTHETIC source', reconciled: true },
  requirementIds: ['SYNTHETIC.R1'],
  goal: 'SYNTHETIC UX review', nonGoals: [],
  acceptance: 'SYNTHETIC acceptance', reason: 'SYNTHETIC reason', evidenceLimits: [],
  mode: 'design', depth: 'quick', platforms: ['Web'],
  model: { provider: 'SYNTHETIC-provider', model: 'SYNTHETIC-model' },
  scope: {
    revision: 1, complete: true, readResources: [],
    writeResources: ['synthetic:/output'], externalActions: [],
    outputResource: 'synthetic:/output', dataClass: 'synthetic', prohibitions: []
  },
  runtimeRef: {
    baseRevision: 1, host: 'SYNTHETIC-host',
    expertProfileId: 'SYNTHETIC.PROFILE', expertProfileRevision: 1
  },
  modules: {
    catalogRevision: 1, contentBudgetUtf16: 40,
    entries: [
      ['UX-CORE', '1'], ['UX-EVIDENCE', '2'],
      ['UX-INTERACTION', '3'], ['UX-WEB', '4']
    ].map(([id, digit]) => ({
      id, version: 'SYNTHETIC-1', sha256: digit.repeat(64),
      utf16Units: 10, reason: `SYNTHETIC ${id}`
    }))
  },
  budget: {
    toolTimeoutSeconds: 20, taskTimeoutSeconds: 1190,
    cleanupSeconds: 10, attemptLimit: 1
  },
  independence: { required: false, from: [] },
  requiredCapabilities: []
};

const catalog = {
  revision: 1,
  entries: request.modules.entries.map(({ reason, ...metadata }) => metadata)
};

const digest = expertRequestDigest(request);
const modulePlan = assessExpertModules(request, catalog);

// A complete decision/environment must use the exact digest and declarations.
// See the frozen contract for their closed schemas and every reason code.
console.log({ digest, modulePlan });
```

## Local commands

Node.js must be `>=22.13.0`. Run only this task's files, including the independently written acceptance suite:

```sh
node --check src/expert-use.js
node --check test/expert-use.test.js
node --check test/expert-use-acceptance.test.js
node --test --test-reporter=tap test/expert-use.test.js
node --test --test-reporter=tap test/expert-use-acceptance.test.js
node --test --test-reporter=tap test/expert-use.test.js test/expert-use-acceptance.test.js
```

These tests use synthetic declarations only; they do not need a `.pm` database, network access, a host, or a model call.

## Non-capabilities

This module does not:

- invoke, install, select automatically, or dispatch a UX expert or model;
- integrate with pi or another host, read process settings, or confirm runtime state;
- load module files, HTML, templates, URLs, or professional content;
- compare declared module hashes with real module bodies;
- access files, networks, subprocesses, browsers, SQLite, project data, sessions, or credentials;
- authenticate user identity, authorization, evidence, profiles, hosts, capabilities, or source provenance;
- reserve/consume an attempt, lock resources, deduplicate concurrent dispatch, persist state, or implement once-only execution;
- safely pause/resume work, handle in-flight revocation, observe actual model completion, or accept a product;
- generate or validate an HTML demo, score UX, prove accessibility/compliance, or run real UX research;
- claim that all T011 cross-layer cases were run. Natural-language matching, real content loading, identity/isolation, concurrent consumption, dispatch lifecycle, revocation behavior, UX scoring, and business acceptance remain outside this pure-data slice.
