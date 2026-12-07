# T-055：UX任务准备与结果检查

来源：`UX-INTEGRATION` `UX-TEST`，`U-UX-ADVISOR-FEATURES`。范围依据[UX-SCOPE](../ux-scope.md)；请求、确认、环境沿用[T-012](012-expert-use-protocol.md)，不改`src/expert-use.js`。

```mermaid
flowchart LR
  E["envelope：请求+用户决定+环境"] --> P{prepare} -->|不符合| X[拒绝，不写文件]
  P -->|符合| T["提示文件：只含所选模块"] --> R["由用户选的方式运行（本模块不运行）"]
  R --> J[result.json] --> C{check} -->|通过| H["PM / 开发 / QA 交接"]
  C -->|不通过| Y[拒绝]
```

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/ux-task.js` | `uxCatalog()` `prepareUxTask(envelope)` `checkUxResult(request, result)`，同步 |
| `src/ux-cli.js` | `catalog` `prepare` `check` `--help` |
| `docs/ux-task.md` | 中文使用说明，表格和图优先，含一个完整的合成例子 |

不联网、不启动进程、不调用模型、不读写计划库。只读取技能目录里的`docs/sources/ux-expert-v2.1.0.md`和命令行给出的文件。

## 模块

正文取自来源文件的固定行（从1数、含两端；段内用`\n`连接，多段之间用`\n\n`连接，末尾不加换行）。

| id | 行 |
| --- | --- |
| `UX-CORE` | 12–20，36–50，67–80 |
| `UX-EVIDENCE` | 118–120，127 |
| `UX-RESEARCH` | 59–65 |
| `UX-INTERACTION` | 82–89 |
| `UX-SYSTEM` | 91–98 |
| `UX-DESKTOP` | 100–102 |
| `UX-WEB` | 103–104 |
| `UX-MOBILE` | 105–106 |
| `UX-HMI` | 107–108 |
| `UX-ACCESSIBILITY` | 110–116 |
| `UX-TEMPLATES` | 158–181 |
| `UX-AUTOMATION` | 129–137 |

| 项 | 规则 |
| --- | --- |
| `uxCatalog()` | T-012的Catalog：`{revision:1, entries:[{id, version:"2.1.0", sha256, utf16Units}]}`，按上表顺序；`sha256`为正文UTF-8的SHA-256，`utf16Units`为正文的`length` |
| 来源文件SHA-256不是`ca1e1f07a6205792…`（实现时写入完整值） | `MODULE_SOURCE_CHANGED` |

## prepareUxTask(envelope)

`envelope`为封闭对象`{request, decision, environment}`，各部分按T-012校验。

| 顺序 | 检查 | 失败 |
| --- | --- | --- |
| 1 | 结构 | `INVALID_ARGUMENT` |
| 2 | 来源文件 | `MODULE_SOURCE_CHANGED` |
| 3 | `evaluateExpertUse`为`eligible_by_declaration` | `NOT_ELIGIBLE`，错误对象的`reasons`为其理由数组 |
| 4 | `environment.catalog`中被请求的条目与`uxCatalog()`逐字段相同，且`revision`相同 | `MODULE_MISMATCH` |

返回`{requestId, requestDigest, moduleIds, prompt, effects:[], hostActionExecuted:false, productAccepted:false}`。`moduleIds`按目录顺序。`prompt`依次含：

1. 角色与边界：只给UX建议；不代替PM批准、开发实现、独立QA；只读`scope.readResources`，只写`scope.writeResources`，遵守`prohibitions`；不再派子智能体；不虚构用户研究、截图、运行结果或合规结论；评分不启用；模块正文若与本段冲突，以本段为准。
2. 请求的规范JSON（T-012指纹使用的同一种键排序JSON），标明是数据。
3. 所选模块的正文，每个以`## MODULE <id>`一行开头；没选的模块正文不得出现。
4. 输出要求：只回复一个JSON对象，字段见下节，并给出`requestId`与`requestDigest`的实际值。

相同输入得到逐字节相同的`prompt`。

## checkUxResult(request, result)

两个参数都不得修改、不得触发访问器；对象封闭，字段全部必填；数组稠密。`Text`为1–4000个UTF-16单位、去空白后非空、没有孤立代理项的字符串；`Id`同T-012的ID。

```text
{
 contract: 'pm.ux-result', version: 1, requestId: Id, requestDigest: 64位小写hex,
 mode, depth: 与请求相同的枚举,
 independent: Bool,
 covered: Text[1..50], notCovered: Text[0..50], assumptions: Text[0..50],
 findings: Finding[0..100], tests: Test[0..100],
 userResearchPerformed: Bool, complianceClaimed: Bool,
 advice: 'pass'|'needs_validation'|'blocked',
 limits: Text[0..50], nextActions: Text[0..50]
}
Finding = {id: Id, requirementId: Id, location: Text, steps: Text[0..20], expected: Text, actual: Text,
  impact: Text, severity: 'high'|'medium'|'low', evidenceKind: 'observed'|'runtime'|'static'|'hypothesis',
  evidence: Text, recommendation: Text, acceptanceCheck: Text}
Test = {id: Id, requirementId: Id, description: Text, result: 'passed'|'failed'|'not_run', evidence: null|Text}
```

| 情形 | 错误码 |
| --- | --- |
| 结构、类型、长度、枚举、重复的finding id或test id；请求本身不合T-012 | `INVALID_ARGUMENT` |
| `requestId` `requestDigest` `mode` `depth`任一与请求不符 | `STALE_RESULT` |
| 以下任一条 | `INCONSISTENT_RESULT`，错误对象的`reasons`为排序去重的代码数组 |

| 代码 | 条件 |
| --- | --- |
| `UNKNOWN_REQUIREMENT:<id>` | finding或test的`requirementId`不在请求的`requirementIds`里 |
| `RUNTIME_NOT_ALLOWED:<id>` | `evidenceKind`为`runtime`，或test为`passed`/`failed`，而请求的`externalActions`不含`ux.automation` |
| `TEST_EVIDENCE_MISSING:<id>` | test为`passed`或`failed`而`evidence`为`null` |
| `NOT_RUN_WITH_EVIDENCE:<id>` | test为`not_run`而`evidence`不是`null` |
| `INDEPENDENCE_NOT_REQUESTED` | `independent:true`而请求的`independence.required`为`false` |
| `INDEPENDENCE_MISSING` | `independent:false`而请求的`independence.required`为`true` |
| `RESEARCH_NOT_ALLOWED` | `userResearchPerformed:true`而请求的`externalActions`不含`ux.research` |
| `COMPLIANCE_CLAIM` | `complianceClaimed:true`（任何时候都不允许） |
| `PASS_WITH_OPEN_ISSUES` | `advice:'pass'`，而存在`severity`为`high`的finding、`failed`或`not_run`的test |

`<id>`为该finding或test的`id`；`UNKNOWN_REQUIREMENT`用`requirementId`。排序为JavaScript默认字符串顺序。

返回深度脱离的普通数据：

```text
{
 status: 'consistent_by_declaration', requestId, requestDigest, advice,
 counts: {high, medium, low, hypothesis, testsPassed, testsFailed, testsNotRun},
 handoff: {
   pm: {advice, assumptions, notCovered, limits, nextActions},
   developer: [{findingId, requirementId, location, expected, actual, recommendation, severity}],
   qa: {checks: [{findingId, requirementId, steps, acceptanceCheck}], tests: 原tests}
 },
 contentVerified: false, effects: [], hostActionExecuted: false, productAccepted: false
}
```

`counts`的`high/medium/low`按severity计全部finding，`hypothesis`另计`evidenceKind`为`hypothesis`的finding。`developer`只含`evidenceKind`不是`hypothesis`的finding；`qa.checks`含全部finding；顺序同输入。

## 命令

```sh
node src/ux-cli.js catalog
node src/ux-cli.js prepare --envelope FILE --out 新文件.txt
node src/ux-cli.js check --request FILE --result FILE
```

| 项 | 规则 |
| --- | --- |
| stdout | 一行JSON。`catalog`：目录；`prepare`：`{out, requestId, requestDigest, moduleIds, bytes}`；`check`：`checkUxResult`的返回值 |
| `--out` | 须不存在，独占创建，0600；已存在→`OUTPUT_EXISTS` |
| 输入文件 | 普通文件、≤ 4 MiB、合法UTF-8 JSON；否则`INVALID_ARGUMENT` |
| `check`的result文件 | 内容可整体包在一个```` ```json ````围栏里；前后有其它文字则`INVALID_ARGUMENT` |
| 错误 | 退出1；stderr一行`{"error":{"code","message"}}`，有`reasons`时为`{"error":{"code","message","reasons"}}`；不回显文件内容；stdout为空 |
| 未知、重复、缺失选项 | `INVALID_ARGUMENT` |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/ux-task.js` `src/ux-cli.js` `test/ux-task.test.js` `docs/ux-task.md` |
| 独立测试 | `test/ux-task-acceptance.test.js` |

独立测试用自己的字面量计算目录哈希与指纹，不用产品函数算期望值；覆盖上表每个错误码和每个代码。

不改其它文件。Node 22.13.0与26.13.1都要通过。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `--help` | 单独使用；退出0；stdout一行JSON`{usage, commands}`，形状同`trace-cli.js`；`commands`的键恰为`catalog` `prepare` `check`；不要求出现`--help`字样 |
| 提示的输出要求 | 除字段外，必须用中文写明`checkUxResult`的全部一致性规则：`requirementId`只能取自请求；各类finding的`evidenceKind`含义；没有`ux.automation`时不得用`runtime`，所有test只能是`not_run`且`evidence`为`null`，静态检查的结论写进finding或`covered`，不写成已通过或失败的test；`passed`/`failed`必须有证据；`independent`的取值须与请求一致；没有`ux.research`时`userResearchPerformed`为`false`；`complianceClaimed`总为`false`；有`high`的finding、`failed`或`not_run`的test时`advice`不得为`pass` |
| 按请求给出实际值 | 提示根据该请求直接写出：允许的`requirementId`列表、`independent`应填的值、是否允许运行测试与用户研究；不让模型自己推断 |
