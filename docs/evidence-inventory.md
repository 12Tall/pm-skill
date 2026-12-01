# Evidence inventory declaration preflight

`src/evidence-inventory.js` provides two synchronous, import-free functions:

- `validateEvidenceInventory(value)` validates the complete closed v1 data shape and returns a detached ordinary-data copy.
- `assessEvidenceInventory(value)` performs the same validation and then checks declaration consistency, returning either `consistent_by_declaration` or `blocked` with sorted reason codes.

## Input

The only accepted root shape is:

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

Every listed field is required and every object is closed. Inputs are checked without invoking accessors. Plain/null-prototype and frozen data are accepted; cycles, unsupported values, invalid descriptors, sparse or extended arrays, unknown fields, duplicate paths, invalid paths/hashes/numbers, and bounded-input violations throw an `Error` whose `code` is `INVALID_ARGUMENT`.

Paths are logical, case-sensitive slash-separated declarations. They are not filesystem resolution, sandboxing, symlink, alias, permission, or cross-OS guarantees.

## Assessment result

Assessment reports all applicable reasons from the contract's 14-code set. Reasons are deduplicated and sorted by code and then path using JavaScript string ordering. `checked` contains exact declaration counts. The remaining fields are always explicit:

```js
{
  filesRead: false,
  contentVerified: false,
  hostActionExecuted: false,
  productAccepted: false,
  effects: []
}
```

A result of `consistent_by_declaration` means only that the supplied declarations agree under these rules. The module does not enumerate or read files, compute content hashes, authenticate a caller or approval, verify worker independence/lifecycle/scope, execute host actions, complete READY, accept a product, or perform Git/database work. Mutually consistent fabricated declarations can therefore be reported as declaration-consistent.
