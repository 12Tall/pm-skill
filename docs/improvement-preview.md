# Offline improvement preview

```mermaid
flowchart LR
  J["reviewed JSON"] --> V{valid v1?}
  V -->|no| E["INVALID_ARGUMENT"]
  V -->|yes| A{"acceptance.status = accepted?"}
  A -->|no| N["NOT_ACCEPTED"]
  A -->|yes| R["Markdown or JSON<br/>publication: not_run"]
```

| Does | Does not |
| --- | --- |
| render a declaration deterministically | read Git, evidence, screenshots, databases or the network |
| escape Markdown, encode links | verify acceptance, package, upload, publish or trigger Actions |

## Input

| Input schema | Reference |
| --- | --- |
| closed version 1 | full contract in T022 |
| sample | [`examples/improvement-preview.json`](../examples/improvement-preview.json) |
| sample boundary | **SYNTHETIC TEST ONLY**: fictional commits and evidence |

| Part | Rule |
| --- | --- |
| `items` | 1–50: `point → before → after`, 1–8 evidence references, 0–8 limitations |
| `changeType` | `functional` / `documentation` |
| `baseCommit` is null | needs `baselineReason`; every `before` is null |
| `baseCommit` is set | differs from `headCommit`; `baselineReason` is null; every `before` has text |
| evidence references | `README.md`, `SKILL.md`, `docs/**/*.md`, `test/**/*.js` |

| `screenshots.status` | `reason` | `pairs` |
| --- | --- | --- |
| `provided` | null | 1–8, commits match base and head |
| `missing` / `not_applicable` | required | none |

| Image declaration | Rule |
| --- | --- |
| path | `docs/images/` reference |
| formats | png, jpg, jpeg, webp |
| metadata | commit, hash and context |
| existence or hash match | not checked |
| comparability or authenticity | not checked |

## Library

```js
import { createImprovementPreview } from '../src/improvement-preview.js';

const result = createImprovementPreview(value);
console.log(result.markdown);
```

Synchronous, no I/O. The result contains:

| Part | Content |
| --- | --- |
| canonical input | detached copy |
| verification labels | declaration-only |
| `publication.status` | always `not_run` |
| `markdown` | escaped items and screenshot declarations |

| Sorted (JavaScript UTF-16 order) | Order kept |
| --- | --- |
| items and screenshot pairs by ID, evidence by path | limitations |

## CLI

```sh
node scripts/improvement-preview.js --input /absolute/normalized/preview.json --format markdown
node scripts/improvement-preview.js --input /absolute/normalized/preview.json --format json
node scripts/improvement-preview.js --help
```

| Input file | Rule |
| --- | --- |
| path | explicit, absolute, normalized |
| type | regular file; final path is not a symlink or hard link |
| content | ≤ 262144 bytes, valid UTF-8, no BOM, JSON |

| Result | stdout | stderr | Exit |
| --- | --- | --- | --- |
| success | Markdown or one-line JSON, plus newline | empty | 0 |
| failure | empty | `{"error":{"code":"...","message":"..."}}` | 1 |

| Code | Cause |
| --- | --- |
| `INVALID_ARGUMENT` | invalid options or content |
| `NOT_ACCEPTED` | valid, but status is `pending` or `rejected` |
| `IO_ERROR` | file could not be read |

Error messages do not echo the input content or path.
