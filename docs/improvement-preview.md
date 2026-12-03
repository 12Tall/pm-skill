# Offline improvement preview

This slice renders a reviewed JSON declaration as deterministic Markdown or JSON. It does not inspect Git, evidence files, screenshots, databases, networks, packages, workflows, or releases.

## Library

```js
import { createImprovementPreview } from '../src/improvement-preview.js';

const result = createImprovementPreview(value);
console.log(result.markdown);
```

`createImprovementPreview(value)` is synchronous and performs no I/O. It accepts only the closed version 1 schema defined by T022. Valid inputs must declare `acceptance.status: "accepted"`; pending or rejected declarations throw an error with `code: "NOT_ACCEPTED"`. Other invalid inputs throw `code: "INVALID_ARGUMENT"`.

The returned object contains:

- a detached canonical input;
- declaration-only verification labels;
- a fixed `publication.status: "not_run"` result;
- safely escaped Markdown with improvement items and screenshot declarations.

Canonicalization sorts items and screenshot pairs by ID and evidence references by path using JavaScript UTF-16 ordering. Limitation order is preserved. References are restricted relative paths and are rendered with URL-encoded path segments. Referenced files are not opened or verified.

## CLI

Use an exact supported Node.js executable:

```sh
node scripts/improvement-preview.js --input /absolute/normalized/preview.json --format markdown
node scripts/improvement-preview.js --input /absolute/normalized/preview.json --format json
node scripts/improvement-preview.js --help
```

The input must be an explicitly named normalized absolute path to a regular file. The terminal path must not be a symlink or hard link. Input is bounded to 262144 bytes, must be fatal-valid UTF-8 without a BOM, and is parsed with standard `JSON.parse` behavior.

On success, stdout contains only the complete Markdown or one-line JSON result followed by a newline. On failure, stdout is empty, exit status is 1, and stderr is one JSON line:

```json
{"error":{"code":"INVALID_ARGUMENT","message":"..."}}
```

I/O failures use `IO_ERROR`; an otherwise valid but unaccepted declaration uses `NOT_ACCEPTED`. Error messages do not echo input content or the sensitive input path.

## Screenshot and publication limits

Screenshot entries are declarations of public relative image references plus commit, hash, and per-side context. This tool does not read images and does not establish that files exist, match their hashes, show comparable environments, or are authentic.

The output is an offline preview only. It does not package, upload, publish, trigger Actions/runners, or verify acceptance. The word `accepted` is treated solely as a validated input declaration.

## Example

[`examples/improvement-preview.json`](../examples/improvement-preview.json) is **SYNTHETIC TEST ONLY**. Its commits, descriptions, and evidence references are fictional test data and are not statements about a real project.
