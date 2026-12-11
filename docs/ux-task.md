# UX 任务准备与结果检查

本模块把已确认的 UX 请求转换成确定性提示文件，并检查返回的声明式 JSON。它**不运行模型、不联网、不启动进程、不读写计划库**。

```mermaid
flowchart LR
  E["envelope：请求 + 决定 + 环境"] --> P[prepareUxTask]
  P -->|通过| F["只含所选模块的 prompt"]
  F --> U["由用户选择的方式运行"]
  U --> R[result JSON]
  R --> C[checkUxResult]
  C --> H["PM / Developer / QA 交接"]
```

## 文件与边界

| 项 | 说明 |
| --- | --- |
| 核心 API | `src/ux-task.js` |
| CLI | `src/ux-cli.js` |
| UX 来源 | `docs/sources/ux-expert-v2.1.0.md`，固定 SHA-256 |
| 请求协议 | [T-012 UX 使用确认纯数据协议][h-012-expert-use-protocol] |
| 范围依据 | [UX-SCOPE](ux-scope.md) |
| Node.js | `>=22.13.0`，ESM，仅 Node 内置模块 |
| 不做 | 模型调用、专家调度、网络、子进程、SQLite、评分、产品批准、合规认证 |

## API

```js
import {
  uxCatalog,
  prepareUxTask,
  checkUxResult,
} from './src/ux-task.js';
```

| 函数 | 输入 | 成功结果 |
| --- | --- | --- |
| `uxCatalog()` | 无 | `{revision:1, entries:[...]}` |
| `prepareUxTask(envelope)` | T-012 的 `{request, decision, environment}` | 请求绑定、模块顺序、确定性 `prompt` 和固定边界字段 |
| `checkUxResult(request, result)` | T-012 Request 与 `pm.ux-result` | 计数及 PM / Developer / QA 交接 |

所有函数同步；不修改输入。普通对象和 `null` 原型对象均可用；访问器、未知键、稀疏数组、循环引用等会被拒绝。

## 目录与提示准备

`uxCatalog()` 每次核对来源文件 SHA-256，再按契约固定行提取正文。目录顺序固定：

```text
UX-CORE → UX-EVIDENCE → UX-RESEARCH → UX-INTERACTION → UX-SYSTEM
→ UX-DESKTOP → UX-WEB → UX-MOBILE → UX-HMI → UX-ACCESSIBILITY
→ UX-TEMPLATES → UX-AUTOMATION
```

`prepareUxTask` 的检查顺序：

| 顺序 | 检查 | 错误码 |
| --- | --- | --- |
| 1 | envelope 与 T-012 三部分结构 | `INVALID_ARGUMENT` |
| 2 | 来源文件固定 SHA-256 | `MODULE_SOURCE_CHANGED` |
| 3 | `evaluateExpertUse(...)` 为 `eligible_by_declaration` | `NOT_ELIGIBLE`，附 `reasons` |
| 4 | 请求/环境所绑定的目录 revision 与所选模块元数据对应本地目录 | `MODULE_MISMATCH` |

成功提示按以下顺序组成：

1. UX 角色与权限边界；
2. 参与 T-012 指纹计算的规范 JSON，并明确标为数据；
3. 仅所选模块，每段以 `## MODULE <id>` 开头；
4. `pm.ux-result` 输出字段、全部一致性规则，以及该请求的实际 `requestId`、`requestDigest`、允许的 `requirementId`、`independent` 值和自动化/研究权限。

| 提示明确写出的规则 | 含义 |
| --- | --- |
| `requirementId` 允许列表 | finding/test 只能引用本请求需求 |
| `observed` / `runtime` / `static` / `hypothesis` | 区分直接观察、获准运行、静态检查和待验证假设 |
| 无 `ux.automation` | 禁止 runtime；test 只能 `not_run` 且 `evidence:null`；静态结论写 finding/covered |
| test 证据 | `passed`/`failed` 必须有证据；`not_run` 不得带证据 |
| 独立性与研究 | `independent` 直接给出应填值；无 `ux.research` 时研究声明必须为 false |
| 合规与通过建议 | 不得声明合规；有 high finding 或 failed/not_run test 时不得建议 pass |

相同输入与相同来源文件产生逐字节相同的提示；权限不会隐式加载 `UX-RESEARCH` 或 `UX-AUTOMATION` 模块正文。

## 结果检查

结果根对象：

```text
{
  contract: 'pm.ux-result', version: 1,
  requestId, requestDigest, mode, depth, independent,
  covered, notCovered, assumptions,
  findings, tests,
  userResearchPerformed, complianceClaimed,
  advice, limits, nextActions
}
```

| 数据 | 范围 |
| --- | --- |
| `Text` | 1–4000 UTF-16 单位；trim 后非空；无孤立代理项 |
| `covered` | 1–50 项 |
| `notCovered` / `assumptions` / `limits` / `nextActions` | 0–50 项 |
| `findings` / `tests` | 0–100 项 |
| finding `steps` | 0–20 项 |
| finding severity | `high` / `medium` / `low` |
| finding evidenceKind | `observed` / `runtime` / `static` / `hypothesis` |
| test result | `passed` / `failed` / `not_run` |
| advice | `pass` / `needs_validation` / `blocked` |

检查优先级：

```mermaid
flowchart LR
  S[结构/类型/长度/枚举] -->|失败| I[INVALID_ARGUMENT]
  S --> B[请求绑定]
  B -->|不符| T[STALE_RESULT]
  B --> K[声明一致性]
  K -->|不符| C["INCONSISTENT_RESULT + 排序去重 reasons"]
  K -->|通过| H[交接数据]
```

成功交接：

| 接收方 | 内容 |
| --- | --- |
| PM | advice、assumptions、notCovered、limits、nextActions |
| Developer | 非 hypothesis finding 的实现相关字段 |
| QA | 全部 finding 的步骤/验收检查，以及原 tests 的脱离副本 |

`contentVerified`、`hostActionExecuted`、`productAccepted` 始终为 `false`；`effects` 始终为空。

## CLI

```sh
node src/ux-cli.js catalog
node src/ux-cli.js prepare --envelope FILE --out 新文件.txt
node src/ux-cli.js check --request FILE --result FILE
node src/ux-cli.js --help
```

| 项 | 行为 |
| --- | --- |
| stdout | 成功时一行 JSON |
| stderr | 失败时一行 `{"error":{"code","message",...}}`；stdout 为空 |
| 输入文件 | 普通文件、最多 4 MiB、合法 UTF-8 JSON |
| result 围栏 | 可整体使用一个 <code>```json</code> 围栏；围栏外不得有其它文字 |
| prepare 输出 | 独占新建，不覆盖，权限 `0600`，内容就是 prompt 字节 |
| 已存在输出 | `OUTPUT_EXISTS` |
| 未知、重复、缺失选项 | `INVALID_ARGUMENT` |

## 完整合成例子

下面例子只构造合成声明并调用本地函数；不会运行模型或执行外部动作。

```js
import { expertRequestDigest } from './src/expert-use.js';
import {
  uxCatalog,
  prepareUxTask,
  checkUxResult,
} from './src/ux-task.js';

const catalog = uxCatalog();
const selectedIds = new Set([
  'UX-CORE',
  'UX-EVIDENCE',
  'UX-INTERACTION',
  'UX-WEB',
]);
const selected = catalog.entries
  .filter((entry) => selectedIds.has(entry.id))
  .map((entry) => ({
    ...entry,
    reason: `SYNTHETIC reason for ${entry.id}`,
  }));

const request = {
  contract: 'pm.expert-use',
  contractVersion: 1,
  role: 'ux-expert',
  requestId: 'SYNTHETIC.REQUEST',
  requestRevision: 1,
  taskId: 'SYNTHETIC.TASK',
  attemptId: 'SYNTHETIC.ATTEMPT',
  source: {
    kind: 'verbatim',
    reference: 'SYNTHETIC request source',
    reconciled: true,
  },
  requirementIds: ['SYNTHETIC.R1'],
  goal: 'Review a synthetic Web form',
  nonGoals: ['No real model call'],
  acceptance: 'Return bounded UX advice JSON',
  reason: 'Demonstrate the local contract',
  evidenceLimits: ['Declarations are synthetic'],
  mode: 'design',
  depth: 'standard',
  platforms: ['Web'],
  model: {
    provider: 'SYNTHETIC-provider',
    model: 'SYNTHETIC-model',
  },
  scope: {
    revision: 1,
    complete: true,
    readResources: ['synthetic:/input'],
    writeResources: ['synthetic:/output'],
    externalActions: [],
    outputResource: 'synthetic:/output',
    dataClass: 'synthetic',
    prohibitions: ['No network'],
  },
  runtimeRef: {
    baseRevision: 1,
    host: 'SYNTHETIC-host',
    expertProfileId: 'SYNTHETIC.PROFILE',
    expertProfileRevision: 1,
  },
  modules: {
    catalogRevision: catalog.revision,
    contentBudgetUtf16: selected.reduce(
      (sum, entry) => sum + entry.utf16Units,
      0,
    ),
    entries: selected,
  },
  budget: {
    toolTimeoutSeconds: 20,
    taskTimeoutSeconds: 100,
    cleanupSeconds: 0,
    attemptLimit: 1,
  },
  independence: {required: false, from: []},
  requiredCapabilities: [],
};

const requestDigest = expertRequestDigest(request);
const binding = {
  requestId: request.requestId,
  requestRevision: request.requestRevision,
  taskId: request.taskId,
  attemptId: request.attemptId,
  requestDigest,
};
const capability = (name) => ({
  name,
  availability: 'supported',
  verification: 'passed',
  evidence: `SYNTHETIC evidence for ${name}`,
});

const envelope = {
  request,
  decision: {
    decisionId: 'SYNTHETIC.DECISION',
    choice: 'confirmed',
    binding: {...binding},
    model: {...request.model},
    source: {
      origin: 'user',
      kind: 'verbatim',
      reference: 'SYNTHETIC confirmation',
      reconciled: true,
    },
    executionAllowed: true,
    evidence: 'SYNTHETIC user evidence',
    revoked: false,
  },
  environment: {
    need: 'needed',
    scopeVerified: true,
    conflict: 'none',
    runtime: {
      revision: 1,
      state: 'confirmed',
      host: 'SYNTHETIC-host',
      evidence: 'SYNTHETIC runtime evidence',
    },
    profile: {
      contract: 'pm.expert-profile',
      contractVersion: 1,
      role: 'ux-expert',
      id: 'SYNTHETIC.PROFILE',
      revision: 1,
      state: 'confirmed',
      host: 'SYNTHETIC-host',
      provider: 'SYNTHETIC-provider',
      model: 'SYNTHETIC-model',
      evidence: 'SYNTHETIC profile evidence',
    },
    modelAvailability: {
      availability: 'supported',
      verification: 'passed',
      evidence: 'SYNTHETIC model evidence',
    },
    capabilities: [
      capability('expert.dispatch'),
      capability('expert.observe'),
      capability('expert.modules'),
    ],
    independence: {
      prepared: true,
      evidence: 'SYNTHETIC preparation evidence',
    },
    execution: {binding: {...binding}, state: 'unused'},
    catalog,
  },
};

const prepared = prepareUxTask(envelope);

// 这里的 result 是合成数据；真实使用时由用户选择的外层方式取得。
const result = {
  contract: 'pm.ux-result',
  version: 1,
  requestId: request.requestId,
  requestDigest,
  mode: request.mode,
  depth: request.depth,
  independent: false,
  covered: ['Synthetic Web form task'],
  notCovered: ['No runtime interaction'],
  assumptions: ['Only supplied declarations were considered'],
  findings: [{
    id: 'SYNTHETIC.F1',
    requirementId: 'SYNTHETIC.R1',
    location: 'Synthetic form',
    steps: ['Inspect the declared form state'],
    expected: 'Errors explain recovery',
    actual: 'Runtime behavior was not supplied',
    impact: 'Validation remains necessary',
    severity: 'medium',
    evidenceKind: 'hypothesis',
    evidence: 'Synthetic declaration only',
    recommendation: 'Run the approved form checks',
    acceptanceCheck: 'Confirm error focus and retained valid input',
  }],
  tests: [{
    id: 'SYNTHETIC.T1',
    requirementId: 'SYNTHETIC.R1',
    description: 'Submit invalid synthetic input',
    result: 'not_run',
    evidence: null,
  }],
  userResearchPerformed: false,
  complianceClaimed: false,
  advice: 'needs_validation',
  limits: ['No browser or user research was run'],
  nextActions: ['Run the approved isolated test'],
};

const checked = checkUxResult(request, result);
console.log({
  moduleIds: prepared.moduleIds,
  promptBytes: Buffer.byteLength(prepared.prompt, 'utf8'),
  checked,
});
```

## 错误码

| 错误码 | 含义 |
| --- | --- |
| `INVALID_ARGUMENT` | 结构、类型、长度、枚举、文件或 CLI 选项不合法 |
| `MODULE_SOURCE_CHANGED` | 固定 UX 来源文件不可用或哈希变化 |
| `NOT_ELIGIBLE` | T-012 声明未达到可用条件；查看 `reasons` |
| `MODULE_MISMATCH` | 所选目录元数据不对应本地固定模块 |
| `STALE_RESULT` | result 的请求绑定、mode 或 depth 已过期 |
| `INCONSISTENT_RESULT` | result 声明自相矛盾；查看排序去重的 `reasons` |
| `OUTPUT_EXISTS` | prepare 的输出路径已经存在 |

## 限制

```text
consistent_by_declaration ≠ 内容已核验
consistent_by_declaration ≠ 模型已运行
consistent_by_declaration ≠ QA 已通过
consistent_by_declaration ≠ 合规认证或产品批准
```

[h-012-expert-use-protocol]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/012-expert-use-protocol.md
