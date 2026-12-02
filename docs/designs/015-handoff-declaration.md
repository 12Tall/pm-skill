# T015：交接声明 v1 冻结设计

状态：**CONTRACT_FROZEN_NOT_IMPLEMENTED**。本文件是下一纯数据切片的工程契约，不是已存在的API、任务批准或完整宿主交接系统。来源与本轮范围见[任务](../tasks/015-handoff-declaration.md)，现有声明清单见[T013契约](../tasks/013-evidence-inventory.md)。字段、限额和理由码为主控工程选择，非用户逐字要求。

## 1. 边界与决策

已确认：主控规划/验收，实现与独立测试分开；旧失败必须保留，未知不能记作已测。T013只检查清单声明；U045的字段缺失、错误codeFiles形状和CHECK漏清单不能由正确的其它hash抵消。

选择：新增`pm.handoff-declaration` v1，使用显式预检封套，不给旧READY自动补字段、不迁移或重写旧证据。不导入受阻的host-protocol/expert-use/ledger。不扩展runtime或UX角色枚举。只接收调用方提供的数据；相互一致的假声明仍可能通过，可信任务绑定、文件观察、认证、生命周期和内容审计留在外层。

未来模块`src/handoff-declaration.js`仅导出三个同步函数：

```js
createHandoffDraft(binding)
validateHandoffDeclaration(value)
assessHandoffDeclaration(value)
```

只允许从`./evidence-inventory.js`导入其两个已交付函数。无其它import、I/O、process/env、时间、随机数、子进程、计时器、网络、SQLite、SDK、eval/Function或输入代码执行；无顶层外部副作用。不得修改T013来迁就新输入。新模块内部使用一份闭合字段描述表驱动校验和草稿构造，不另写一套会漂移的模板字段列表。独立测试使用契约字面量oracle，不复制实现内部描述表。

封套不等于落盘READY：`binding`是调用方声明的预期契约；`ready`是待检查的交接内容；`inventory`是另行提供的T013清单声明。未来观察器可读取READY后构造封套，但本切片不实现读取，也不要求把整个封套写回READY。尤其不能将含自身hash的inventory嵌入READY，制造自引用hash循环。

## 2. 安全数据规则与基础类型

与T013相同的自有可枚举数据属性规则：仅Object.prototype/null原型对象、Array.prototype/null原型稠密数组；冻结与非循环共享引用允许。拒绝getter/setter且不得调用getter，拒绝symbol键、隐藏业务属性、洞、额外数组属性、其它原型、循环、undefined/function/bigint/symbol、负数、-0、非安全整数。动态路径键（包括合法的`__proto__`）必须保留为普通自有数据，不得触发继承setter或改变输出原型。

每个API输入独立计数：根深度0，最大16；最多40000值节点；字符串值合计1000000 UTF-16单元；普通对象最多100键，键最长300且无NUL；数组最多1000项，业务表可更窄。共享节点每次出现分别计数/复制。12000层畸形数据必须受控拒绝，不能泄漏原生RangeError/TypeError。恶意Proxy trap、硬实时/内存隔离不保证。输出为深度脱离的普通对象/数组；不保留输入别名、冻结性或null原型；不修改输入。

- `Id`：primitive string，全串匹配`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`。
- `ModelToken`：primitive string，全串匹配`^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,119}$`；只是精确字符串，不查询提供方或模型可用性。
- 上述匹配均要求匹配长度等于输入长度；不得利用JS正则`$`在末尾换行前匹配的行为接受控制字符、首尾空白或额外后缀。
- `Attempt`：1..Number.MAX_SAFE_INTEGER；只是标签，不代表已分配尝试次数。
- `Count`：0..1000安全整数；`PositiveCount`为1..1000。计执行叶，不是test断言数、工时或工作量。
- `Path`、`Sha256`、`File={path,bytes,sha256}`逐字采用T013第2.1节；路径不做规范化/解析，不保证OS可创建或无链接/别名/TOCTOU问题。
- `Paths(n)`、`Files(n)`为0..n数组，同一数组内path唯一；`Ids`为0..100个Id且同一数组内唯一。跨集合重叠用于比较，默认不禁止。
- `CodeMap`是0..32个自有Path键→Sha256字符串的普通/null原型对象。这里是动态键映射，不是`source/self/independent/guide`分组对象；不得把嵌套File或别名静默转成hash。
- `Identity`闭合且全部必需：`{taskId:Id,runId:Id,attempt:Attempt,role:'implementer'|'tester',provider:ModelToken,model:ModelToken}`。

以下所有对象闭合、所有列出的字段必需，只有明确标记`null`的位置可用null。不存在隐式默认/类型转换/裁剪/自动修正/字段别名。缺键、未知键/版本、错误形状/标量、同一集合重复或超限均抛Error，`code==='INVALID_ARGUMENT'`；message不稳定。结构合法但声明不一致返回blocked，不抛错。

## 3. 唯一字段表

`Binding`全部字段如下；预期值本身仍不具备授权真实性。

| 字段 | 类型/限制 |
| --- | --- |
| taskId, runId, attempt, role, provider, model | 与Identity的六字段相同 |
| controls | `{manifestPath:Path,readyPath:Path}`，两路径不同 |
| codePaths | 1..32个唯一Path；确切候选集合，不只包含源码 |
| requiredPaths | Paths(128)，契约要求的其它直接清单路径 |
| preserved | Files(128)，预期保持的历史绑定 |
| executionPolicy | `current_only`、`inherited_only`或`mixed` |
| minimumCurrentProductCommands | Count，不自动从历史计数推算 |

`Handoff`封套恰好三个字段：`{binding:Binding,ready:Ready,inventory:T013Input|null}`。非null inventory必须原样通过T013结构规则，包括其独立的深度8/20000节点等限制，不能只按本模块更大预算放宽它。

`Ready`全部字段和草稿值如下。草稿值只由create生成；validate/assess不得填缺项。

| 字段 | 类型 | 草稿值 |
| --- | --- | --- |
| contract | 字面量`pm.handoff-declaration` | 同左 |
| version | 字面量1 | 1 |
| identity | Identity或null | null |
| completed | boolean | false |
| ready | boolean | false |
| independentReviewCompleted | boolean | false |
| evidenceComplete | boolean | false |
| productAccepted | 字面量false | false |
| verdict | `pending`、`pass`或`blocked` | pending |
| blockers | Ids | [] |
| codeFiles | CodeMap | {} |
| artifacts | 下述Artifacts | 八个槽均null |
| findings | Findings或null | null |
| execution | Execution或null | null |
| failureEvidence | Files(128) | [] |

`Artifacts`恰好八个必需槽，每槽为File或null：`designed`、`audit`、`findings`、`review`、`commands`、`check`、`unchangedProof`、`manifest`。它们表示分别交付的文件；不因review存在而省略audit，不因CHECK为PASS而省略其它字段。manifest是控制文件，不能要求它直接列入自身manifest。

`Findings`恰好四个必需Ids：`open`、`resolved`、`processDeviations`、`blockers`。这只是交接内容的声明摘要；不读取findings文件检查是否确有这些键。任何未决项保守阻塞本预检；已记录的过程偏差本身不自动阻塞，也不被抹去。

`Execution`恰好两个字段：

- `current`：`{productCommands:Count,receipt:File,results:File}`，三字段全必需。即使本次0产品命令，也必须显式提供本轮命令收据和结果摘要声明；0不是未知的默认替代。
- `inherited`：0..16个Inherited，内部identity.runId唯一。

`Inherited`恰好七字段：`{identity:Identity,sourceReady:File,receipt:File,results:File,unchangedProof:File,codeFiles:CodeMap,productCommands:PositiveCount}`。旧来源须保持原身份与文件绑定；不以当前身份复制一份再声称是新执行。只支持同任务、完全相同候选集合/hash的继承；版本改变、部分复用和跨任务兼容性证明不在v1范围，不能靠一句“等价”通过。

productCommands只记录相应运行新执行的产品命令叶，含当轮失败/红对照/复跑，不是仅最终绿命令；继承项记录其原运行的计数。本模块不解析TAP、每Node测试数、命令内容/时间/退出码或失败是否真实解决；这些必须保留在receipt/results及外层审计。failureEvidence显式列出应保留的初次失败、修正前快照和负门禁File；空数组只是提交者声明，不能证明历史无失败。外层可信Binding必须列出已知必留文件，不能让提交者自行缩小范围。

## 4. 三个API的精确行为

createHandoffDraft先完整校验Binding，返回新的Handoff：binding为脱离副本；ready逐字段采用第3节草稿值；inventory为null。不会将预期身份抄为已观察身份、自动生成hash/通过结果/继承记录，或把未测记0。每次新调用及输出节点不共享引用。草稿是结构合法但必然blocked；模板不是许可、完成声明或可直接投递的READY。

validateHandoffDeclaration完整执行第2、3节，返回深度脱离的普通数据封套。保留字段值、字符串大小写与所有数组顺序，对象键顺序无需保留。不得执行第5节关系判断；字段齐全但缺证据/身份不符可以通过validate。

assessHandoffDeclaration先执行同样结构校验，再执行第5节所有适用规则。没有“第一条错误就提前成功”或按PASS短路。inventory非null时调用T013 assess，保留其完整结果；本模块不修改inventory.requiredPaths来静默补足声明。任何本地理由或T013 blocked均导致blocked。

## 5. 关系、覆盖与诊断

符号：B=binding，R=ready；I/M/O/P分别是inventory、manifest.entries、ownedPaths、preserved的按path映射/集合；Q=inventory.requiredPaths；A取B.controls的两路径。T013对它自己的controls独立检查，与B不符也不被自动纠正。

- F是所有非null artifact File、current receipt/results、每项Inherited的四个File及failureEvidence。每个File按其声明位置检查，最终相同诊断去重。
- E是B.codePaths、B.requiredPaths和F中除`artifacts.manifest`这个槽以外的所有path的集合。不是从提交者的Q反推“必需项”。
- N是非null artifacts七个非manifest槽及current receipt/results的path集合（本轮交接产物）。manifest/READY的自有检查由T013负责；候选源码和继承文件不强迫声明为本轮自有。
- H为B.preserved、所有Inherited四个File、以及failureEvidence中path不在O的File集合。相同path可有多份预期元数据，矛盾不覆盖掉；逐一比较并去重理由。
- 八个非null artifact槽path必须彼此不同。current receipt/results可复用commands/check，且必须与相应非null槽的整个File相等。每个Inherited内部四个File的path彼此不同；不同历史运行间允许共享内容相同的历史文件。

全部本地诊断为`{code,field,value}`。field为下表给定的字面字段名（不插入数组下标），value是null或表中指定Path/Id。以(code,field,value)去重；先code，再field，再value按原始JS UTF-16升序，null排在字符串前；不使用locale排序。各规则独立，不生成未触发的理由；缺观测不能当成元数据不匹配。数组重排不影响排序后的关系理由。

| code | field；value | 精确触发条件 |
| --- | --- | --- |
| IDENTITY_UNREPORTED | ready.identity；null | R.identity为null |
| IDENTITY_MISMATCH | ready.identity.K；null | 非null identity的K与B同名字段不同；K逐一为六个Identity字段 |
| COMPLETION_NOT_DECLARED | ready.completed；null | 不为true |
| READY_NOT_DECLARED | ready.ready；null | 不为true |
| EVIDENCE_NOT_DECLARED | ready.evidenceComplete；null | 不为true |
| VERDICT_NOT_PASS | ready.verdict；null | 不为pass |
| INDEPENDENCE_DECLARATION_MISMATCH | ready.independentReviewCompleted；null | B.role=tester时不为true，implementer时不为false |
| FINDINGS_UNREPORTED | ready.findings；null | findings为null |
| OPEN_FINDING | ready.findings.open；Id | 每个open项 |
| BLOCKING_FINDING | ready.blockers；Id | R.blockers与非null findings.blockers的并集每项 |
| FINDING_STATE_CONFLICT | ready.findings；Id | 同时在open和resolved |
| FINDING_BLOCKER_NOT_OPEN | ready.findings.blockers；Id | findings.blockers中但不在open |
| READY_BLOCKERS_MISMATCH | ready.blockers；null | findings非null且两处blockers集合不等 |
| CODE_PATH_MISSING | ready.codeFiles；Path | B.codePaths中但不在codeFiles |
| CODE_PATH_UNEXPECTED | ready.codeFiles；Path | codeFiles键不在B.codePaths |
| CODE_HASH_MISMATCH | ready.codeFiles；Path | inventory非null，codeFiles该path在I但sha不同 |
| ARTIFACT_UNREPORTED | ready.artifacts.S；null | S为八个槽之一且值null |
| MANIFEST_PATH_MISMATCH | ready.artifacts.manifest；Path | 非null manifest槽path不是B.controls.manifestPath；value为槽path |
| ARTIFACT_ALIAS | ready.artifacts；Path | 两个及以上非null artifact槽共用该path |
| REFERENCE_USES_CONTROL | ready.references；Path | F除manifest槽以外的File使用A中的path |
| CURRENT_EXECUTION_REFERENCE_MISMATCH | ready.execution.current.receipt或ready.execution.current.results；null | execution及对应commands/check槽非null，但两个File任一元数据不同 |
| EXECUTION_UNREPORTED | ready.execution；null | execution为null |
| EXECUTION_POLICY_MISMATCH | ready.execution；null | current_only要求inherited为空；inherited_only要求current.productCommands=0且至少1个继承；mixed要求current.productCommands>0且至少1个继承；非null执行声明不满足选中规则 |
| CURRENT_COMMAND_MINIMUM_NOT_MET | ready.execution.current.productCommands；null | execution非null且当前计数小于B.minimumCurrentProductCommands |
| INHERITED_TASK_MISMATCH | ready.execution.inherited.identity.taskId；runId | 该继承身份taskId与B不同 |
| INHERITED_RUN_REUSED | ready.execution.inherited.identity.runId；runId | 继承runId等于B.runId |
| INHERITED_CODE_MISMATCH | ready.execution.inherited.codeFiles；runId | 该CodeMap键集不精确等于B.codePaths，或与R.codeFiles的整个键值映射不同 |
| INHERITED_REFERENCE_ALIAS | ready.execution.inherited；runId | 该继承内部四个File复用了path |
| INVENTORY_UNREPORTED | inventory；null | inventory为null |
| INVENTORY_BLOCKED | inventory；null | T013 assess返回blocked；具体14类原诊断另保留 |
| CONTROL_PATH_MISMATCH | inventory.controls.K；null | inventory非null且K与B.controls不同；K分别manifestPath/readyPath |
| TASK_PATH_IS_CONTROL | binding.requiredPaths；Path | E中的path属于A；即使它来自codePaths或某引用也使用此固定field |
| REQUIRED_PATH_UNDECLARED | inventory.requiredPaths；Path | inventory非null，E中但不在Q |
| TASK_FILE_UNOBSERVED | inventory.inventory；Path | inventory非null，E中但不在I |
| TASK_ENTRY_MISSING | inventory.manifest.entries；Path | inventory非null，E中但不在M |
| REFERENCE_UNOBSERVED | ready.references；Path | inventory非null，F中的path不在I |
| REFERENCE_METADATA_MISMATCH | ready.references；Path | inventory非null，F中的path在I但任一bytes/sha不同 |
| CURRENT_FILE_NOT_OWNED | inventory.ownedPaths；Path | inventory非null，N中但不在O |
| PRESERVATION_UNDECLARED | inventory.preserved；Path | inventory非null，H的path不在P |
| PRESERVATION_BINDING_MISMATCH | inventory.preserved；Path | inventory非null，H的path在P但任一bytes/sha不同 |

inventory为null时仍检查不依赖I/M/O/P/Q的所有规则；依赖它的规则不作虚假缺项推导。H中failureEvidence的旧/新分类也等到inventory非null才使用。execution/findings/identity为null时同理：保留对应UNREPORTED，不推造其子结构的比较结果。E可用当前已声明引用构造；缺失的artifact槽仍由ARTIFACT_UNREPORTED阻塞。

## 6. 固定结果与不可外推项

assess返回闭合普通对象，全部键如下；checked不是测试成绩：

```js
{
  status: 'consistent_by_declaration' | 'blocked',
  reasons: [{ code, field, value }],
  inventoryAssessment: null | T013Assessment,
  checked: {
    codeFiles, // R.codeFiles键数
    requiredPaths, // E.size
    currentProductCommands, // execution为null则null，否则当前Count
    inheritedProductCommands // execution为null则null，否则[{runId, productCommands}]按runId排序
  },
  filesRead: false,
  contentVerified: false,
  identityAuthenticated: false,
  lifecycleVerified: false,
  independenceVerified: false,
  hostActionExecuted: false,
  productAccepted: false,
  effects: []
}
```

无理由且T013未blocked才为consistent_by_declaration；inventory为null有明确理由，不可能通过。不得输出canStart、mayCommit、获批准或已验收。所有输出与本次输入及此前返回对象都无引用共享。

本切片不能证明：File存在/hash属实、READY/Findings/收据文件内容等于封套声明、身份/权限/来源真实性、独立性或设计先后、实际模型、正常stop/settled/exit、工具/队列结束、预算/尝试消费/并发锁、安全暂停、严格50%压缩、跨宿主行为、真实测试结果或产品接受。外层仍必须逐项审计；不能把schema PASS、OS0、绿计数或本结果当充分条件。

## 7. 冻结与后续

本轮只冻结上述文档，不创建模块或独立测试，也不生成可执行prototype。主控静态检查只验证文档结构/链接/范围/绑定，不执行第5节产品逻辑。验收场景与角色文件/命令矩阵见[任务第4节](../tasks/015-handoff-declaration.md)。

未来先冻结新执行包、精确候选hash和一实现/一独立预算；新上下文禁止递归、自动重试、降安全设置或借旧额度。真实观察器/生命周期协议/调度、pi→Claude Code适配、UX调用及数据同步分别立项。T005、HP001、T012/U045门禁不因这个新schema改变；T013/T014历史阅读完整性也不能由本轮hash核对重建。
