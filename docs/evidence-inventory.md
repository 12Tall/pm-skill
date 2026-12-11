# Evidence inventory declaration preflight

```mermaid
flowchart LR
  I["declarations (plain data)"] --> V{closed v1 shape?}
  V -->|no| E["throws INVALID_ARGUMENT"]
  V -->|yes| A{declarations agree?}
  A -->|yes| C[consistent_by_declaration]
  A -->|no| B["blocked + reasons"]
```

| Command-line entry | Input boundary |
| --- | --- |
| [`src/preflight-cli.js inventory`](preflight.md) | reads one JSON file only; declared files are not read |

`src/evidence-inventory.js`, synchronous, no imports:

| Function | Returns |
| --- | --- |
| `validateEvidenceInventory(value)` | detached copy of the validated data |
| `assessEvidenceInventory(value)` | validation plus the consistency result |

## Input

```js
{
  contract: 'pm.evidence-inventory',
  version: 1,
  controls: { manifestPath, readyPath },
  inventory: [{ path, bytes, sha256 }],
  manifest: {
    entries: [{ path, bytes, sha256 }],
    exclusions: [path]
  },
  ownedPaths: [path],
  requiredPaths: [path],
  preserved: [{ path, bytes, sha256 }]
}
```

| Accepted | Rejected with `INVALID_ARGUMENT` |
| --- | --- |
| every field present, closed objects | missing or unknown fields |
| plain, null-prototype or frozen data | accessors (never invoked), cycles, unsupported values |
| dense arrays | sparse or extended arrays, inputs over the size limits |
| unique, valid paths, hashes and numbers | duplicates or invalid values |

| Paths | Rule |
| --- | --- |
| form | logical, case-sensitive and slash-separated |
| disk | not resolved on disk |
| guarantees absent | sandbox, symlink, alias, permission or cross-OS guarantee |

## Assessment result

| Group | Reason codes (14) |
| --- | --- |
| Control files | `CONTROL_FILE_UNOBSERVED` `CONTROL_PATH_NOT_OWNED` |
| Exclusions | `EXCLUSION_MISSING` `EXCLUSION_NOT_ALLOWED` `EXCLUDED_ENTRY_PRESENT` |
| Owned files | `OWN_FILE_UNOBSERVED` `OWN_FILE_OMITTED` |
| Required files | `REQUIRED_FILE_UNOBSERVED` `REQUIRED_ENTRY_MISSING` `REQUIRED_PATH_EXCLUDED` |
| Manifest entries | `MANIFEST_ENTRY_UNOBSERVED` `MANIFEST_METADATA_MISMATCH` |
| Preserved files | `PRESERVED_FILE_UNOBSERVED` `PRESERVED_FILE_CHANGED` |

| Assessment output | Rule |
| --- | --- |
| reasons | all applicable reasons are reported and deduplicated |
| sorting | by code then path, using JavaScript string order |
| `checked` | holds the declaration counts |
| fields below | never change |

```js
{
  filesRead: false,
  contentVerified: false,
  hostActionExecuted: false,
  productAccepted: false,
  effects: []
}
```

| `consistent_by_declaration` means | It does not mean |
| --- | --- |
| the supplied declarations agree with each other | files were listed, read or hashed |
| | a caller, approval or worker was verified |
| | a host action, READY, acceptance, Git or database step happened |

Fabricated declarations that agree with each other also pass.
