# UX expert-use pure-data protocol

| Module | Contract | API style |
| --- | --- | --- |
| `src/expert-use.js` | [`docs/tasks/012-expert-use-protocol.md`][h-012-expert-use-protocol] | four synchronous APIs |

```js
validateExpertRequest(value)
expertRequestDigest(request)
assessExpertModules(request, catalog)
evaluateExpertUse(request, decision, environment)
```

Command-line entry: [`src/preflight-cli.js expert`](preflight.md) (reads one JSON file, no expert or model call).

The module is host-independent JavaScript ESM. It uses only `node:crypto` for SHA-256 and performs no I/O.

## Request shape

A request is a closed object with this shape:

| Group | Required content |
| --- | --- |
| identity | `contract: 'pm.expert-use'`, `contractVersion: 1`, `role: 'ux-expert'` |
| IDs | request/task/attempt IDs and a positive request revision |
| purpose | declared source, requirement IDs, goal, non-goals, acceptance, reason, evidence limits |
| UX selection | one of nine UX modes; `quick \| standard \| deep`; one or more declared platforms |
| model | explicitly supplied `{provider, model}`; no automatic model default |
| scope | bounded read/write logical resources, external actions, output resource, data class, prohibitions |
| references | runtime/profile revisions |
| modules | metadata selection and UTF-16 content budget |
| limits | tool/task/cleanup limits and `attemptLimit: 1` |
| independence | declaration and required capability names |

| Validation area | Rule |
| --- | --- |
| keys | all documented keys are required; unknown keys are rejected |
| bounded values | IDs, resources, versions, text, numbers, arrays, descriptors, nesting, node count, total string size |
| accepted objects | ordinary or null-prototype objects; frozen data |
| rejected structure | accessors, symbols, nonenumerable business fields, sparse/extended arrays, cycles |
| rejected values | unsupported prototypes or invalid scalar values |
| getters | not invoked |
| invalid input | throws an `Error` with: |

```js
error.code === 'INVALID_ARGUMENT'
```

No defaults, coercion, Unicode normalization, or case folding are performed. Outputs are detached ordinary data.

## Request digest

| Digest step | Rule |
| --- | --- |
| validate | complete request |
| object keys | recursively sorted with JavaScript's default string ordering |
| arrays | preserve order |
| serialization | no whitespace; UTF-8 encoding |
| return | lowercase SHA-256 hex digest |

| Digest binds | Digest does not prove |
| --- | --- |
| every request field | a user signature |
| model, scope, permissions | an authorization or execution token |
| module order, budgets, evidence declarations | module body bytes match declared hashes |

## Module assessment

| `assessExpertModules(request, catalog)` result | Meaning |
| --- | --- |
| `consistent_by_declaration` | declared module metadata agrees |
| `blocked` | includes sorted exhaustive reason codes |

| Module rule | Detail |
| --- | --- |
| always required | `UX-CORE`, `UX-EVIDENCE`, the mode module, each selected platform module |
| detected problems | stale catalogs; missing/changed metadata; unrelated platform modules |
| also detected | undeclared automation permission; content-budget excess |
| `selectedIds` | requested IDs only |
| `declaredUtf16Units` | sum of request declarations, including missing or changed entries |
| catalog extras | not selected |
| `quick` | does not remove required modules |
| `deep` | does not add modules automatically |

| Metadata consistency does not mean | Status |
| --- | --- |
| files were found or content was loaded | not verified |
| real hashes were checked or permissions authenticated | not verified |
| aliases/TOCTOU were handled | not verified |
| the module set was proven minimal | not verified |

## Decision and environment

| Decision form | Required content |
| --- | --- |
| `null` | no declaration |
| closed declaration: binding | request IDs/revision/digest |
| closed declaration: content | choice; source; optional evidence |
| closed declaration: control | revocation flag; execution permission |

| Decision value | Rule |
| --- | --- |
| `specified` / `confirmed` | treated equally by v1; require an explicit model matching the request |
| └─&nbsp;execution | may still set `executionAllowed: false` |
| `declined` / `deferred` | require `model: null` and `executionAllowed: false` |
| positive declaration | needs a reconciled, verbatim user source to avoid `USER_SOURCE_UNVERIFIED` |
| summary-only data | not promoted to verified user permission |
| binding mismatch | produces `USER_DECISION_STALE` |
| permission-bearing field change | changes the digest |

| Environment declaration | Verification status |
| --- | --- |
| need, scope verification, conflicts | caller declarations |
| runtime/profile snapshots, model availability | caller declarations |
| capabilities, independence preparation | caller declarations |
| execution snapshot and catalog | caller declarations |
| evidence strings and `supported`/`passed`/`confirmed`/`prepared`/`unused` | not independently verified facts |

## Eligibility evaluation

| `evaluateExpertUse` | Rule |
| --- | --- |
| validation | request, decision, and complete environment |
| validation timing | also runs when the expert is not needed or the decision is missing |
| return | one of: |

```text
eligible_by_declaration
not_eligible
```

It gathers all applicable reasons, sorted:

| Reason group | Included checks |
| --- | --- |
| purpose | need; source reconciliation; scope; conflicts |
| decision | user decision, refusal, staleness, revocation |
| runtime | runtime/profile/model mismatches |
| readiness | capability declarations; independence preparation; execution availability |
| planning | module planning |

| Capability set | Names |
| --- | --- |
| fixed | `expert.dispatch`, `expert.observe`, `expert.modules` |
| independence | additionally requires `expert.independent` |
| request-specific | added to the fixed set |

| Eligible result means | It does not verify |
| --- | --- |
| supplied declarations are mutually consistent under this deterministic contract | actual authorization or runtime configuration |
| — | model availability or profile identity |
| — | independent context isolation or evidence provenance |
| — | a real expert result |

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

| Test data | Not needed |
| --- | --- |
| synthetic declarations only | `.pm` database; network access; host; model call |

## Non-capabilities

| This module does not | Details |
| --- | --- |
| invoke | install, select automatically, or dispatch a UX expert or model |
| integrate with a host | pi or another host; read process settings; confirm runtime state |
| load content | module files, HTML, templates, URLs, or professional content |
| verify hashes | compare declared module hashes with real module bodies |
| access systems | files, networks, subprocesses, browsers, SQLite, project data, sessions, credentials |
| authenticate | user identity, authorization, evidence, profiles, hosts, capabilities, source provenance |
| manage attempts | reserve/consume; lock resources; deduplicate concurrent dispatch; persist state |
| enforce once-only use | implement once-only execution |
| control work | safely pause/resume; handle in-flight revocation |
| observe or accept | actual model completion; product acceptance |
| evaluate UX | generate/validate HTML demo; score UX; prove accessibility/compliance; run real UX research |
| claim all T011 cases ran | cross-layer cases are not all claimed as run |
| └─&nbsp;outside this slice | natural-language matching; real content loading; identity/isolation |
| └─&nbsp;outside this slice | concurrent consumption; dispatch lifecycle; revocation behavior |
| └─&nbsp;outside this slice | UX scoring; business acceptance |

[h-012-expert-use-protocol]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/012-expert-use-protocol.md
