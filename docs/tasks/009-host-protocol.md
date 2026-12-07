# T-009：宿主无关协议 v1（冻结实施契约）

状态：U-032已批准实施与独立测试，派工准备中。文档ID未入库、未核对真实库编号。本任务承接[T008设计](../designs/008-host-integration.md)，是明确裁剪的纯逻辑增量，不实现整个适配器。

## 1. 权限与PDCA

U-032当前原话：`允许`。直接回应“两独立gpt-5.6-sol上下文实现并测试宿主无关JavaScript协议，仅合成数据、不接宿主、不读真实库”。本轮开发worker模型请求已获批准，与被测产品的宿主/模型调用严格分开。

- 主控冻结接口/验收，两个独立`openai-codex/gpt-5.6-sol`上下文顺序执行：实现一次；其正常完成且READY/作用域核验通过后独立测试一次。每阶段1190秒TERM+至多10秒清理，总不超过1200秒；这是本轮工程预算，不挪用U029等旧额度。
- 提供方错误、超时、未完成或阻塞发现保留原件；不自动重启、换模型、绕过检查或额外派第三个上下文。主控不写产品实现/独立测试来补完成证据。
- 实现先写PLAN，测试先写DESIGNED（读取候选前），再写各自代码/测试与证据；行动摘要采用ReAct/PDCA，不要求内部推理链。
- 本轮无SQLite（包括合成SQLite）、真实库、业务模型请求、适配器加载、网络安装、全局/项目宿主配置改动、runtime/权重确认、台账重试、commit/push。
- 只运行本任务两个明确测试文件，禁止npm test/发现式全仓测试和旧ledger验证器。历史107/152/HTML8不并入新计数。

## 2. 文件与交付范围

| 角色 | 可写 |
| --- | --- |
| 实现 | `src/host-protocol.js`、`test/host-protocol.test.js`、`docs/host-protocol.md`；`.pm/reports/host-protocol-implement/**`；`.pm/reviews/host-protocol-implement.md` |
| 独立测试 | `test/host-protocol-acceptance.test.js`；`.pm/reports/host-protocol-test/**`；`.pm/reviews/host-protocol-test.md` |
| 主控 | 本任务/requirements阶段记录、`docs/reports/009-host-protocol.md`、`.pm/checkpoints/T009.md`、T008交接后续指针；本轮任务包/运行/验收本地证据 |

所有既有产品/测试/指南/HTML文件冻结；57个既有非忽略文件除requirements外56个hash保护。T008设计/报告/任务及FINAL-CHECK、旧ledger RESULT保留历史。核心模块只含纯JS同步计算，不import现有业务模块或pi SDK；不得有文件、网络、进程、时钟、随机数、环境变量读写或模块顶层副作用。可用语言内置对象；不引依赖。测试/证据脚本允许内置Node测试/文件/进程工具，但仅本轮SYNTHETIC临时目录和规定文件。

## 3. 通用数据约束

全部导出为下文六个命名函数，无默认export。无隐式默认值/参数转换；输入不修改，返回深度脱离的普通数据；不要求freeze。无效参数抛`Error`且`code:'INVALID_ARGUMENT'`；合法结构但非法事件顺序/身份冲突抛`code:'INVALID_STATE'`。没有错误消息精确文本契约。

- 对象仅接受Object.prototype或null原型、自己的可枚举data属性；拒绝额外键、Symbol、getter/setter、非枚举业务字段，不调用getter。数组须真实稠密，仅length及0..length-1的可枚举data元素，无额外键/Symbol/accessor。拒绝循环；不承诺能在不触发Proxy trap的情况下识别恶意Proxy。
- ID：未trim的`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`。逻辑资源ID：`^[A-Za-z][A-Za-z0-9_.:/-]{0,199}$`；它不是文件路径，不解析大小写/链接/别名。
- 普通短文本：string、1..300 JS UTF-16 code units、`value === value.trim()`、不含NUL。goal/acceptance上限2000；来源/evidence上限2000。null仅在显式允许处可用。不得把空白串/数字规范化为合法值。
- 整数均safe integer。布尔必须boolean。列表上限按下文，字符串去重不忽略大小写；错误输入不能部分更新状态。
- 所有事件列表上限2000（含重复副本）；空列表允许。每事件`eventId:ID, sequence:1..MAX_SAFE_INTEGER`；首次唯一事件sequence=1，之后唯一事件严格+1。同eventId的结构等价副本（对象键序不影响等价，数组顺序影响）可重复、无效果；同ID异内容、不同ID占同sequence、gap/乱序均INVALID_STATE。不得排序后“修复”流。无效schema仍INVALID_ARGUMENT。
- 本模块只校验调用方提供的声明。来源/确认/能力/哈希verified等字段不是身份认证、实际hash校验、沙箱、宿主状态或运行证据；文档必须写明。

## 4. validateTaskEnvelope(value)

严格接受并返回脱离输入的同形对象，所有字段必需：

```text
{
  schemaVersion: 1,
  taskId: ID, runId: ID, attemptId: ID,
  role: 'implementer' | 'tester',
  source: { kind: 'verbatim' | 'summary', reference: Text2000, reconciled: boolean },
  goal: Text2000, acceptance: Text2000,
  readResources: ResourceId[0..100 unique],
  writeResources: ResourceId[0..100 unique],
  scopeComplete: boolean,
  runtime: { revision: positive safe integer, host: ShortText, provider: ShortText, model: ShortText },
  budget: { toolTimeoutSeconds: 1..120, taskTimeoutSeconds: 1..1200, cleanupSeconds: 0..10, attemptLimit: 1 },
  requiredCapabilities: ID[0..16 unique]
}
```

预算还须toolTimeoutSeconds<=taskTimeoutSeconds，taskTimeoutSeconds+cleanupSeconds<=1200。单位不是毫秒；20000不得当普通工具秒数。read/write可含同一资源，写模式优先。schemaVersion非1拒绝，不猜未来版本。source.kind为verbatim不自动说明来源已核实，reconciled仍参与门禁。

## 5. evaluateStart(envelope, gate)

先严格validate envelope，再严格校验gate（全字段必需）：

```text
{
  authorization: { allowed: boolean, runId: ID, attemptId: ID, evidence: null | Text2000 },
  runtime: {
    revision: positive safe integer, state: 'pending' | 'confirmed' | 'revoked',
    host: ShortText, provider: ShortText, model: ShortText,
    confirmationEvidence: null | Text2000
  },
  capabilities: [0..16 unique name: {
    name: ID, availability: 'unknown' | 'supported' | 'unsupported',
    verification: 'not_run' | 'passed' | 'failed', evidence: null | Text2000
  }]
}
```

返回精确`{allowed:boolean,reasons:string[],effects:[]}`。收集所有适用理由，去重后按JS默认sort排序；仅空reasons时allowed=true：

- authorization.allowed不为true或evidence为null：AUTHORIZATION_MISSING。
- 授权runId/attemptId不匹配：AUTHORIZATION_SCOPE_MISMATCH。
- source.reconciled=false：SOURCE_UNRECONCILED；scopeComplete=false：SCOPE_INCOMPLETE。
- runtime非confirmed或confirmationEvidence=null：RUNTIME_NOT_CONFIRMED。
- runtime.revision与envelope不同：RUNTIME_STALE；host不等：HOST_MISMATCH；provider/model任一不等：MODEL_MISMATCH。
- 每个requiredCapabilities缺失，或不是supported+passed+非null evidence：`CAPABILITY_UNVERIFIED:<name>`。

它不调用RuntimeStore、不确认runtime、不查询模型/凭据、不派工。effects总为空。

## 6. reduceRun(envelope, events)

重放**宿主无关归一化观察**，不是pi/RPC JSONL解析器。事件共用`eventId,sequence,runId,attemptId,type`，run/attempt须与envelope匹配，否则INVALID_STATE。下列payload字段均必需、不得多余：

| type | 附加字段 |
| --- | --- |
| started | `gate`，同上 |
| assistant_end | `provider,model:ShortText, stopReason:'stop'|'toolUse'|'error'|'aborted'|'length'|'unknown'` |
| agent_end | 无；单独出现不代表完成 |
| tool_start | `toolCallId:ID,parentToolCallId:null|ID` |
| tool_end | `toolCallId:ID,isError:boolean` |
| settled | `aborted:boolean,queuedCount:0..10000` |
| process_exit | `exitCode:null|0..255,signal:null|ShortText,timedOut:boolean` |
| artifact | `ready,scopeVerified,hashesVerified,evidenceVerified:boolean,blockers:ID[0..100 unique]` |
| provider_blocked | `evidence:Text2000` |

非空流首个唯一事件必须started，且只一次；started即使gate拒绝也保留观察，不假报未运行。toolCallId一轮内不复用；子工具开始时parent必须仍active，不允许自身为parent。tool_end必须匹配active工具；父工具结束时不能仍有active子工具，互不依赖工具结束可乱序。任何assistant_end可更新“最后assistant”，不能跳过无文本失败；实际模型集合保留全部，不因最后匹配而掩盖之前不同模型。

settled/process_exit/artifact各至多一次；settled之后只允许artifact/process_exit；process_exit之后只允许artifact（两规则同时适用）。artifact可在settled/exit之前或之后；不能用第二个artifact覆盖ready:false。其它不满足上述次序或重复tool/settled/exit均INVALID_STATE。settled时仍有活动工具可作为不完整观察保留（后续不再允许tool_end补成成功）。

返回精确：

```text
{
 runId, attemptId, status, reasons: sorted unique string[],
 actualModels: [{provider,model}], activeToolIds: sorted ID[],
 lastStopReason: null | StopReason, lastSequence: nonnegative safe integer,
 startGate: null | evaluateStartResult,
 productAccepted: false, effects: []
}
```

actualModels去重，按provider再model的JS字符串比较排序（不用localeCompare）；lastSequence仅唯一事件计数。

空流：not_started、reasons=['NOT_STARTED']、其余空/null/0。非空收集全部适用reason：

- gate拒绝START_GATE_DENIED；任意实际模型与envelope不符UNEXPECTED_MODEL；缺assistant MISSING_ASSISTANT；最后非stop FINAL_NOT_STOP；最后error/length另加FINAL_MODEL_ERROR；最后aborted另加ABORTED。
- provider_blocked存在：PROVIDER_BLOCKED；settled缺失MISSING_SETTLED，aborted则ABORTED，queuedCount>0则QUEUED_INPUT；有active工具ACTIVE_TOOLS；任意tool_end.isError则TOOL_ERROR。
- 无process_exit或exitCode为null且signal为null：MISSING_EXIT；timedOut：TIMED_OUT；signal非null：SIGNALLED；exitCode非null且非0：EXIT_FAILURE。
- 缺artifact：MISSING_ARTIFACT；有artifact时ready=false→READY_FALSE，scope/hash/evidence false分别SCOPE_UNVERIFIED/HASHES_UNVERIFIED/EVIDENCE_UNVERIFIED，blockers非空→BLOCKING_FINDINGS。

status取以下首个满足条件项，全部reason仍保留：
1. PROVIDER_BLOCKED→provider_blocked；2. TIMED_OUT→timed_out；3. ABORTED→cancelled；4. SIGNALLED或EXIT_FAILURE→process_failed；5. FINAL_MODEL_ERROR→model_failed；6. 有除READY_FALSE/BLOCKING_FINDINGS/TOOL_ERROR外的任意reason→incomplete；7. 剩余有reason→completed_with_findings；8. 无reason→completed_verified。

completed_verified仅表示**输入声明完整且一致**，不是模块读取产物、验证实际host或主控接受产品。tool失败即使后来处理也保守保留finding；更细的失败豁免不在v1。旧assistant error可在后续正常终态恢复，显式provider_blocked不可被正常stop覆盖。

## 7. assessConflict(activeEnvelopes, incoming)

active最多32个、runId唯一、不能与incoming.runId相同；全部先validate。资源为不访问文件系统的逻辑ID，调用方负责把路径别名、共享DB/配置等映射到同一ID；scopeComplete=false表示范围不完整，不能当无冲突。

每个active与incoming同ID资源至少一方write则冲突；只读交集不冲突。每对任一scopeComplete=false即进入unknownRunIds，即使该对已有已知冲突也保留未知标记。返回精确：

```text
{ classification:'conflict'|'unknown'|'none',
  affectedRunIds: sorted union(conflicting and unknown),
  conflicts:[{runId,resources:sorted ResourceId[]}], unknownRunIds:sorted ID[], effects:[] }
```

conflicts按runId排序，无交集不放入。优先conflict、其次unknown、否则none。active为空时返回none（没有既有工作可冲突），不据此宣称incoming范围完整。本函数不登记计划/派工/锁文件/中止现有任务。

## 8. assessHold(observation)

严格对象`{affected:boolean, capability:'unknown'|'supported'|'unsupported', acknowledged:boolean, activeToolCount:0..10000, queuedInputCount:0..10000, checkpointValid:boolean}`。

返回精确`{status, reasons:sorted string[], effects:[]}`：affected=false→not_required/reasons=[]；否则capability非supported→pause_unavailable/reasons=['PAUSE_UNAVAILABLE']；其余收集ACK_MISSING、ACTIVE_TOOLS、QUEUED_INPUT、CHECKPOINT_INVALID。无理由→held_at_boundary，有理由→hold_requested。不丢输入，不输出abort/kill/clear_queue；acknowledged是调用方声明，不证明真实host已暂停。

## 9. reduceCompaction(events)

纯重放策略，不调用摘要模型/宿主、不改设置/会话。事件共用eventId/sequence/type，去重/连续序号同第3节。schema：

| type | 其它字段（全必需） |
| --- | --- |
| context | `epoch:ID,provider,model:ShortText,window:null|positive safe integer,capability:{availability,verification,evidence}`（同第5节能力字段但无name） |
| sample | `epoch:ID,tokens:null|nonnegative safe integer,kind:'canonical_projection_estimate'|'last_usage_plus_tail_estimate'|'unknown',boundary:'pre_prompt'|'between_turns'|'unsupported'` |
| begin | `epoch:ID,requestId:ID` |
| finished | `epoch:ID,requestId:ID,outcome:'success'|'error'|'aborted',recordId:null|ID` |

非空首个唯一事件必须context。每个context的epoch不能重复使用；新context重设当前测量/失败状态，但保留尚未结束的旧pending请求，不取消它。sample非当前epoch忽略，不关联旧模型用量。begin/finished必须匹配pending的requestId/epoch；begin只一次；finished须已begin；不匹配/无请求INVALID_STATE。success必须recordId非null，error/aborted必须null，否则INVALID_ARGUMENT。

返回精确：

```text
{ epoch:null|ID, phase:'unknown'|'armed'|'requested'|'compacting'|'awaiting_fresh_measurement'|'blocked',
  threshold:null|positive safe integer, lastTokens:null|nonnegative safe integer,
  pending:null|{requestId:ID,epoch:ID,tokensBefore:nonnegative safe integer,started:boolean},
  lastSequence:nonnegative safe integer,
  decision:'none'|'request_compaction'|'wait'|'ignore_stale'|'blocked'|'unavailable',
  reason:null|ReasonCode, hostActionExecuted:false }
```

空流：unknown/null/null/null/0，decision=none、reason=null。context：threshold仅在window已知时取ceil(window/2)，用安全精确整数算法；phase=unknown,lastTokens=null,decision=none,reason=null，即使旧pending存在也只保留它。

每个唯一事件重置decision/reason为none/null再按规则计算；重复副本完全不改变结果（含上次decision）。sample按以下优先级：

1. epoch不同→ignore_stale/STALE_EPOCH，其他状态不变。
2. 若pending存在→wait/REQUEST_OUTSTANDING，不改变phase/lastTokens；一个请求未完成前不产生第二个。
3. phase=blocked→blocked/REARM_REQUIRED，不自动恢复。
4. window未知或tokens=null或kind=unknown→unavailable/MEASUREMENT_UNKNOWN，lastTokens=null；保留awaiting_fresh_measurement（若已有），否则phase=unknown。
5. capability不是supported+passed+非null evidence→unavailable/CAPABILITY_UNVERIFIED；boundary=unsupported→unavailable/BOUNDARY_UNSUPPORTED。二者都保留phase与lastTokens，不当成功。
6. 有效样本lastTokens=tokens；若原phase=awaiting_fresh_measurement且tokens>=threshold→blocked/STILL_ABOVE_THRESHOLD，禁止自动压缩循环（v1保守地不论是否部分下降）。
7. tokens<threshold→phase=armed，无决策；tokens>=threshold→phase=requested，pending={requestId:sample.eventId,epoch,tokensBefore:tokens,started:false}，decision=request_compaction。初始已经超阈值也触发，不用固定100000或仅上升沿。

begin：pending.started=true；若pending.epoch为当前epoch，phase=compacting；若是旧epoch，phase保持当前，decision=wait/reason=PREVIOUS_EPOCH_REQUEST。finished：清pending；旧epoch的完成→ignore_stale/STALE_COMPLETION，当前phase/lastTokens不变；当前success→awaiting_fresh_measurement,lastTokens=null；当前error/aborted→blocked,lastTokens=null,decision=blocked,reason=COMPACTION_FAILED/COMPACTION_ABORTED。

未知/压缩后null不当0、不触发无限重试；新context是调用方提供的新代次，不代表本模块验证过用户重新授权。计量kind保留在输入记录，不宣称canonical与显示估算精确等同。精确50%宿主触发、保留边界正确性、热加载、实际测量来源等仍未验收。

## 10. 验收与交付

每个worker分别在Node22.13.0、26.13.1跑自己的明确测试文件及新模块语法；测试独立方另跑两个文件联合/中文空格最小副本。副本只放package.json、新模块、新测试；合成临时文件清理，不复制任何`.pm`/DB/session/旧产品。

```sh
/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node --test test/host-protocol.test.js
/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node --test test/host-protocol.test.js
# 独立方使用 test/host-protocol-acceptance.test.js，再显式列上述两个文件联合。
```

主控复跑双版本自测/独立/联合/中文空格联合，检查6个API完整形状、错误code与故障原因，不能仅看exit0或计数。最低覆盖：严格纯数据/getter不执行/不变性；全部start门禁；OS0+error、最终错误覆盖旧成功、agent_end缺settled、模型错、artifact false/hash未验、timeout/信号/provider错误；交错/嵌套工具、事件重复与gap；逻辑资源读读/读写/unknown/不影响无关run；缺暂停能力/在途工具/队列；奇偶/极大窗口、等号、初始超限、unknown/null、双请求、失败不重试、epoch变更旧回调、压缩后仍超限。

实现READY：`{task:'T-009-IMPLEMENT',completed,ready,blockers,codeFiles:{path:sha256},commands:[...],evidenceManifest:'本角色路径'}`。测试READY同形task=`T-009-TEST`，另`reviewCompleted,verdict:'ACCEPT_PURE_PROTOCOL_ONLY'|'DO_NOT_ACCEPT'`。所有命令记录版本/参数、timeout单位、exit/signal、测试passed/failed/skipped/cancelled、原始输出hash；证据清单独立列hash，不互相循环hash。最终实际model/stopReason/agent_settled/OS退出/READY与hash由主控核对，不靠自报。

未知能力与未来工作：本轮不实现JSONL/UTF8流解析、真实任务注册持久化/去重派工、进程/会话恢复、路径解析/锁/沙箱、事件时间戳认证、真实hash/证据认证、长驻RPC或任何host adapter。归一化事件重放/重复事件处理不等于真实任务幂等调度。这些未完成部分保留，不以纯逻辑测试冒称整个H01–H10通过。
