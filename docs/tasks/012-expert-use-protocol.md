# T-012：UX使用确认纯数据协议 v1（冻结实施契约）

## 1. 目标、来源与严格边界

目标：独立的JavaScript ESM模块校验UX请求、计算内容指纹、检查模块元数据计划与使用确认声明。**不执行专家、宿主、内容加载、HTML生成或数据库操作。**

用户要求：U035规定默认推荐sol但实际用到时须用户指定或确认、渐进式引入；U039/U040将HTML demo归入UX能力域。U038的开发许可仅有续接摘要，rawText:null，不重构为逐字输入。当前直接输入U043：`ok，全部完成吧，测试没问题的话就自动合并提交，进行下一项`，承接待办并批准通过测试/主控审核后的逐项提交。来源编号仅为文档标识，不是数据库分配。

关联R004/R005/R008/R009/R011/R012/R013/R014/R020/R022/R026–R032。下列精确API/类型/限额/错误码是主控的工程冻结选择，不冒充用户逐字设计。T011为上游设计草案；本文件是本切片独立、完整的规范。T001/T009 v1保持不变，不能传expert字段到旧接口、冒充tester或导入受HP001阻塞的模块。

实施与独立测试各一个新的`openai-codex/gpt-5.6-sol`开发上下文，各1190秒执行+最多10秒清理（总≤1200秒）。实现正常完成、范围/证据核对通过才启动独立测试。不增加U038额度，不使用U032/U033/台账旧额度；拦截/超时不自动新开上下文、换模型或规避检查。独立测试不能修源码，主控不代写产品或代替独立测试。业务UX调用仍须具体任务/model许可，开发worker不是业务UX调用。

仅新文件：`src/expert-use.js`、`test/expert-use.test.js`、`test/expert-use-acceptance.test.js`、`docs/expert-use.md`及本任务/阶段报告。主控另更新requirements与自己的本地证据；worker只能写任务包列出的路径。既有源码、测试、HTML、来源归档、T011设计/历史结果、根SKILL、package/config都保护。禁止SQLite（包括合成）、网络/安装、产品CLI、真实库/私有会话/凭据、旧测试发现、专家附录/浏览器/评分器执行。不得把范围约定当成OS沙箱。

## 2. 四个公开函数与共有规则

模块**恰好**四个命名导出，无默认导出：

```js
validateExpertRequest(value)
expertRequestDigest(request)
assessExpertModules(request, catalog)
evaluateExpertUse(request, decision, environment)
```

- 全部同步、确定性、不修改任何输入；所有对象/数组结果是与输入脱离的普通数据。可将null原型输入规范化为普通Object原型输出，不承诺保持原型或属性插入顺序。
- 唯一允许的产品import为Node内置`node:crypto`的SHA-256用途；无需第三方依赖。禁止其它I/O、process/environment、时间/随机、计时器、网络、文件/数据库、子进程、pi SDK/旧业务模块，禁止顶层副作用、eval/Function或根据数据执行代码。
- 非法结构/值/越限：抛`Error`，`code === 'INVALID_ARGUMENT'`。不承诺message文本；不泄漏普通畸形数据触发的原生TypeError/RangeError。合法但不满足使用条件的数据返回理由，不抛INVALID_STATE；本切片没有事件状态机。
- 所有列出的对象键**全部必填且仅限这些键**；不补默认值/强制转换，undefined不等于null。不接受Symbol键、访问器或非enumerable业务字段；检查时不得调用getter。对象原型仅Object.prototype或null。数组必须是真数组、dense、仅length及enumerable数据索引，无额外属性/Symbol/访问器。冻结/只读描述符可接受。
- 拒绝循环引用；无环共享引用允许（按出现位置计数并脱离输入）。不承诺恶意Proxy无trap或任意对象的硬实时/内存隔离。
- 对每个API参数分别施加：根深度0，沿属性/元素每步+1，最大深度16；最多10000个数据值节点（含容器/primitive/null，每次出现计1）；字符串值UTF-16长度总和≤200000；单对象own键≤100；单数组length≤200。更窄schema限额仍适用。null决策只占1节点。
- 类型：`Bool`严格boolean；整数为Number安全整数且禁止负零。`Pos`为1..Number.MAX_SAFE_INTEGER；所有范围均闭区间。
- `Text`：字符串1..2000 UTF-16单元、等于自身trim、无NUL；`Short`同规则但最大300。不会规范化Unicode或大小写。
- `ID`：`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`；`Resource`：`^[A-Za-z][A-Za-z0-9_.:/-]{0,199}$`，仅逻辑标识，不是文件系统路径认证。
- `Version`：`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$`；`Digest`：64个小写十六进制字符。
- 列表中的唯一性为大小写敏感、逐值相等；对象列表按指定ID键唯一。reasons/selectedIds只按JS默认字符串顺序排序并去重，不用localeCompare。一般输入数组不排序。
- schema中的null只在显式nullable字段允许；证据字符串/verified/权限/能力是调用者声明，不是认证、来源核实或文件字节校验。

## 3. Request：validateExpertRequest / expertRequestDigest

`validateExpertRequest`返回通过全部共有规则与下列schema的数据副本，不判断真实用户意图。所有字段：

```text
{
 contract: 'pm.expert-use', contractVersion: 1, role: 'ux-expert',
 requestId: ID, requestRevision: Pos, taskId: ID, attemptId: ID,
 source: {kind: 'verbatim'|'summary', reference: Text, reconciled: Bool},
 requirementIds: unique ID[1..32],
 goal: Text, nonGoals: unique Text[0..20], acceptance: Text, reason: Text,
 evidenceLimits: unique Text[0..20],
 mode: 'research'|'design'|'prototype'|'audit'|'redesign'|
       'design-system'|'implementation-review'|'accessibility'|'acceptance',
 depth: 'quick'|'standard'|'deep',
 platforms: unique ('Desktop'|'Web'|'Mobile'|'Industrial/HMI')[1..4],
 model: {provider: Short, model: Short},
 scope: {
   revision: Pos, complete: Bool,
   readResources: unique Resource[0..100], writeResources: unique Resource[0..100],
   externalActions: unique ID[0..16], outputResource: null|Resource,
   dataClass: 'synthetic'|'approved_project_data', prohibitions: unique Text[0..20]
 },
 runtimeRef: {baseRevision: Pos, host: Short, expertProfileId: ID, expertProfileRevision: Pos},
 modules: {catalogRevision: Pos, contentBudgetUtf16: integer 1..1000000, entries: ModuleRequest[0..12]},
 budget: {toolTimeoutSeconds: integer 1..120, taskTimeoutSeconds: integer 1..1200,
          cleanupSeconds: integer 0..10, attemptLimit: 1},
 independence: {required: Bool, from: unique ID[0..32]},
 requiredCapabilities: unique ID[0..16]
}
```

附加schema约束：
- scope.outputResource非null时必须存在于writeResources；读/写可重叠，不进行路径解析或锁定。externalActions/prohibitions是声明，不能执行/认证权限或解析自然语言冲突。
- toolTimeoutSeconds≤taskTimeoutSeconds，taskTimeoutSeconds+cleanupSeconds≤1200。
- independence.required为true时from至少1项；false时from必须为空。没有实际上下文ID隔离证明。
- modules.entries按id唯一；允许0项以便模块评估返回缺失理由。必要模块由评估器检查，不在请求schema中自动补齐。
- 不接受未来contractVersion或其它role；model必填只是候选/指定数据，**不存在默认sol**。approved_project_data仅为未来声明值；本阶段测试仅合成元数据、不读真实数据。

模块ID枚举（仅逻辑目录，不是已有模块文件）：

```text
UX-CORE UX-EVIDENCE UX-RESEARCH UX-INTERACTION UX-SYSTEM
UX-DESKTOP UX-WEB UX-MOBILE UX-HMI UX-ACCESSIBILITY UX-TEMPLATES UX-AUTOMATION
```

```text
ModuleRequest = {id: 上述枚举, version: Version, sha256: Digest,
                 utf16Units: integer 1..1000000, reason: Text}
CatalogEntry  = {id: 上述枚举, version: Version, sha256: Digest,
                 utf16Units: integer 1..1000000}
Catalog       = {revision: Pos, entries: CatalogEntry[0..12]，按id唯一}
```

`expertRequestDigest(request)`：先完整校验Request；对所有对象递归按键名JS默认顺序排列，数组顺序保持，primitive使用JSON.stringify规定的表示；得到无空白规范JSON，用UTF-8编码计算SHA-256，返回小写64位hex。null原型与普通对象且内容相同时同hash；对象插入顺序无关；**任何字段/数组顺序变化均参与指纹**，即使该数组在业务上是一组标识也不偷偷排序。不进行Unicode归一化。此处确实计算请求内容hash，但它不是用户签名/执行令牌，也不核验模块正文hash。

## 4. assessExpertModules(request, catalog)

两个参数先分别完整校验，再收集所有适用理由：

| 条件 | 理由 |
| --- | --- |
| catalog.revision不等于request.modules.catalogRevision | CATALOG_STALE |
| 请求选中的模块不在catalog | MODULE_MISSING:<id> |
| 已有条目的version/sha256/utf16Units任一不同 | MODULE_CHANGED:<id> |
| 未选UX-CORE或UX-EVIDENCE，每缺一项 | CORE_MODULE_REQUIRED:<id> |
| 未选该mode所需模块 | MODE_MODULE_REQUIRED:<id> |
| 未选目标平台模块，每缺一项 | PLATFORM_MODULE_REQUIRED:<id> |
| 选择了不在本次platforms中的平台模块 | UNRELATED_PLATFORM_MODULE:<id> |
| 选UX-AUTOMATION但externalActions未含ux.automation | AUTOMATION_PERMISSION_MISSING |
| 所有请求条目的utf16Units之和大于contentBudgetUtf16 | CONTENT_BUDGET_EXCEEDED |

mode必要模块：research→UX-RESEARCH；design-system→UX-SYSTEM；accessibility→UX-ACCESSIBILITY；其余六种mode→UX-INTERACTION。平台映射Desktop/Web/Mobile/Industrial/HMI分别为UX-DESKTOP/UX-WEB/UX-MOBILE/UX-HMI。

允许有理由的其它非平台模块；本函数不解析reason是否真正必要，不保证已经最小化专业内容。quick不去掉上述必需项，deep不自动加所有模块。catalog可有未请求条目，不因此选择/加载它们。缺失条目只报MISSING，不同时报CHANGED；其它独立条件仍收集。预算按全部请求条目声明值求和，包括缺失/不一致条目，不采用catalog值代替。

返回恰为：

```text
{
 status: reasons为空 ? 'consistent_by_declaration' : 'blocked',
 selectedIds: 请求条目的id，排序,
 declaredUtf16Units: 请求条目utf16Units之和（空为0）,
 reasons: 排序去重理由,
 contentLoaded: false, effects: [], hostActionExecuted: false, productAccepted: false
}
```

selectedIds表示请求选择，不表示已校验文件或已加载。没有路径/URL/正文/可执行命令字段；reason中的代码样式文本仍是数据。路径别名/真实内容大小/TOCTOU/磁盘/权限验证均属未来加载器，元数据一致不证明它们。

## 5. Decision和Environment

复用绑定类型：

```text
Binding = {requestId: ID, requestRevision: Pos, taskId: ID, attemptId: ID, requestDigest: Digest}
Decision = null | {
 decisionId: ID, choice: 'specified'|'confirmed'|'declined'|'deferred',
 binding: Binding, model: null|{provider: Short, model: Short},
 source: {origin: 'user'|'other', kind: 'verbatim'|'summary', reference: Text, reconciled: Bool},
 executionAllowed: Bool, evidence: null|Text, revoked: Bool
}
```

specified/confirmed必须有model；declined/deferred必须model:null且executionAllowed:false。正向选择可以executionAllowed:false，以表示“只选模型，未允许执行”。source/evidence均为声明。v1不将仅有summary的Decision直接作为用户许可：须上游核对真正原文来源后用准确来源声明，不能由库改写summary为verbatim。Request可以来自已核对的summary。

```text
Availability = {availability: 'unknown'|'supported'|'unsupported',
                verification: 'not_run'|'passed'|'failed', evidence: null|Text}
Capability = {name: ID, availability: 同上, verification: 同上, evidence: null|Text}
Environment = {
 need: 'needed'|'not_needed'|'unknown', scopeVerified: Bool,
 conflict: 'none'|'conflict'|'unknown',
 runtime: null|{revision: Pos, state: 'pending'|'confirmed'|'revoked', host: Short, evidence: null|Text},
 profile: null|{
   contract: 'pm.expert-profile', contractVersion: 1, role: 'ux-expert',
   id: ID, revision: Pos, state: 'pending'|'confirmed'|'revoked',
   host: Short, provider: Short, model: Short, evidence: null|Text
 },
 modelAvailability: Availability,
 capabilities: Capability[0..16]，按name唯一,
 independence: {prepared: Bool, evidence: null|Text},
 execution: {binding: Binding, state: 'unused'|'in_flight'|'consumed'},
 catalog: Catalog
}
```

profile是新命名空间的声明快照，不是修改T001配置/SQLite schema或已建立真实专家profile。runtime/profile缺失可明确为null，不用0/空串代未知。independence.prepared只声明隔离准备，不证明实际运行独立。execution只是传入快照，不是锁/账本或已执行的原子扣次。

## 6. evaluateExpertUse(request, decision, environment)

先完整校验三个参数（即使need为not_needed或decision为null，也不跳过其它schema检查）。计算请求hash，调用模块评估，收集下列**全部**适用理由，不按失败优先级提前退出：

| 条件 | 理由 |
| --- | --- |
| need为not_needed / unknown | EXPERT_NOT_NEEDED / NEED_UNCONFIRMED |
| request.source.reconciled为false | REQUEST_SOURCE_UNRECONCILED |
| request.scope.complete为false | SCOPE_INCOMPLETE |
| environment.scopeVerified为false | SCOPE_UNVERIFIED |
| conflict为conflict / unknown | RESOURCE_CONFLICT / CONFLICT_UNRESOLVED |
| decision为null（不再检查其其它字段） | USER_DECISION_MISSING |
| 非null decision.source的origin不是user、kind不是verbatim或reconciled为false | USER_SOURCE_UNVERIFIED |
| 非null decision.binding任何字段不同于当前请求/计算hash | USER_DECISION_STALE |
| 非null decision.revoked为true | USER_DECISION_REVOKED |
| choice为declined / deferred | USER_DECLINED / USER_DEFERRED |
| choice为specified/confirmed且executionAllowed=false | EXECUTION_NOT_AUTHORIZED |
| choice为specified/confirmed且evidence=null | USER_EVIDENCE_MISSING |
| choice为specified/confirmed且provider/model不完全匹配request.model | USER_MODEL_MISMATCH |
| runtime为null（仅此项，不检查不存在的runtime其它字段） | RUNTIME_MISSING |
| runtime存在但state非confirmed或evidence=null | RUNTIME_NOT_CONFIRMED |
| runtime存在但revision不匹配runtimeRef.baseRevision | RUNTIME_STALE |
| runtime存在但host不匹配runtimeRef.host | HOST_MISMATCH |
| profile为null（仅此项，不检查不存在的profile其它字段） | PROFILE_MISSING |
| profile存在但state非confirmed或evidence=null | PROFILE_NOT_CONFIRMED |
| profile存在但id不匹配runtimeRef.expertProfileId | PROFILE_MISMATCH |
| profile存在但revision不匹配runtimeRef.expertProfileRevision | PROFILE_STALE |
| profile存在但host不匹配runtimeRef.host | PROFILE_HOST_MISMATCH |
| profile存在但provider/model不匹配request.model | PROFILE_MODEL_MISMATCH |
| modelAvailability不是supported+passed+非null evidence三者全满足 | MODEL_UNVERIFIED |
| 必要能力缺失或不是supported+passed+非null evidence三者全满足，每项 | CAPABILITY_UNVERIFIED:<name> |
| request.independence.required且environment.independence非prepared:true+非null evidence | INDEPENDENCE_UNPREPARED |
| execution.binding任何字段不同于当前请求/计算hash | EXECUTION_SCOPE_MISMATCH |
| execution.state不是unused | ATTEMPT_UNAVAILABLE |
| 模块评估每条理由r | MODULE_PLAN:<r> |

必要能力集合：固定`expert.dispatch`、`expert.observe`、`expert.modules`，加request.requiredCapabilities；若要求独立，再加`expert.independent`。对并集逐项检查，不因请求漏列而省略固定项。额外capability不影响判定。理由中的模型/宿主比较均大小写敏感；不存在fallback或猜测provider。

返回恰为：

```text
{
 status: reasons为空 ? 'eligible_by_declaration' : 'not_eligible',
 requestDigest: 计算出的请求指纹,
 reasons: 排序去重理由,
 modulePlan: assessExpertModules的结果,
 effects: [], hostActionExecuted: false, productAccepted: false
}
```

specified与confirmed两条路径待遇相同；合法当前确认可重复引用，不强迫重复问同一问题。纯调用不消费execution、不持久化、更不派工；相同数据重复调用结果相同，不能据此声称单次执行/并发去重已实现。权限相关字段变化会改变hash，旧绑定因此失效，不能自动迁移旧确认。用户源/授权/能力/配置/证据/内容真实性、实际模型、真实终态、独立性与运行中撤销处理仍由未来宿主层核验。

## 7. 必须覆盖的验收

- 精确四导出；合法普通/null原型/冻结数据、拷贝脱离及输入不变。
- 逐类字段/类型/未知键/版本/枚举、数字边界/负零、Unicode、稀疏/额外数组键、Symbol、nonenumerable、getter计数0、循环/无环共享、深度/大小限额。包含至少12000层畸形额外值，四API的对应参数均受控拒绝；不是测试或修复旧HP001模块。
- 指纹独立oracle：排序对象键后JSON+UTF8 SHA256；对象插入顺序/null原型无关，数组顺序及全部许可字段均有影响，不引用产品指纹函数计算全部期望。
- 模块公共/模式/平台矩阵、缺失/变更/版本、预算等于/超出、无关平台/额外catalog/automation许可、quick/deep不自动增删、组合理由与排序、输出常量。
- 用户缺省/仅模型/指定非sol/确认/拒绝/暂缓/来源/撤销/各绑定字段过期；范围/host/runtime/profile/model/capability/independence/执行额度及组合理由。不得仅断言status而忽略精确reason与不产生effects。
- 重复调用无消费、无自动选择/调度/文件加载/旧schema修改。源码静态审阅其imports/禁止副作用，测试不能把字符串扫描当一般安全证明。
- 两个精确Node分别自测/独立/联合；中文空格最小副本只复制package.json与该module/两个新test，语法与联合计数一致。无网络/SQLite/产品模型/宿主测试，不运行npm test或旧套件。
- T011的22条跨层规格不是本切片全部执行：这里只落实纯层适用部分；自然语言对应、真实内容加载、身份认证/隔离、并发扣次、真实调度与生命周期/撤销、UX评分/业务验收仍not_run。

## 8. 命令、证据、完成和提交门禁

Linux x64精确二进制：

```text
/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node
/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node
```

分别核对版本`v22.13.0`/`v26.13.1`。实现阶段每版运行version、module/self语法与下述自测；独立阶段每版运行version、三JS语法、独立与联合，然后最小副本三JS语法/联合；主控在独立完成门禁后再分别跑version/三语法/自测/独立/联合与副本三语法/联合，共22条命令。

```sh
node --check src/expert-use.js
node --check test/expert-use.test.js
node --check test/expert-use-acceptance.test.js
node --test --test-reporter=tap test/expert-use.test.js
node --test --test-reporter=tap test/expert-use-acceptance.test.js
node --test --test-reporter=tap test/expert-use.test.js test/expert-use-acceptance.test.js
```

普通bash timeout为20秒；单套120秒、有界批量300秒，不能超worker总预算；spawnSync.timeout用20000/120000毫秒。仅移除NODE_OPTIONS/NODE_NO_WARNINGS/NODE_REDIRECT_WARNINGS/NODE_PENDING_DEPRECATION，不打印其它环境值。保存每条命令路径/参数/cwd/精确Node/单位/exit/signal/error/stdout/stderr及SHA-256，TAP tests/pass/fail/cancelled/skipped/todo。不得以exit0或绿色计数代替命令与语义审阅；初始失败及修正理由保留，不能覆盖成一次成功。

实现先成功写PLAN，再改源码/跑产品；独立先成功写DESIGNED，再读源码/自测/指南/实现报告。每阶段输出命令记录、review、FINDINGS（无发现也写空数组）、证据manifest、READY与四/三候选hash；实现只列其三文件，独立列四文件。临时文件仅在自己的报告根下，finally清理。

主控逐项核对实际模型、最后assistant stop、最终settled非aborted、无遗留工具/队列、一次性进程关闭/限时、PLAN/DESIGNED成功事件顺序、READY内容、原始命令/产物hash、允许范围和保护文件。OS0/agent_end/文件存在均不单独算完成；原始失败/错误不隐藏。任何提供方拦截/超时/未完成保留阻塞，不启动下游或代替独立工作。

只有独立与主控验收完成、无开放阻塞、暂存差异已审核，才可按U043本地提交。当前main没有另设的功能分支则不制造merge；精确暂存本增量，禁止混入既有未验收src/测试、私有.pm文件/日志/数据库或批量add。测试通过不自动证明整个UX、HTML、宿主或项目已交付，不确认权重/runtime；本任务不执行push。
