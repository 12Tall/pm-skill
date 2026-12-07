# T-008：宿主集成设计

**仅文档设计；未实现适配器，未验收宿主功能。** 主控依据原T008任务研究 pi 1.6.1；任务全文现归档为本机输入`O-TASKDOC-008-CB0F6C684680`（[查询说明](../../README.md#本项目自管理)）。核心继续保持 JavaScript ESM / Node.js，不 import pi SDK。本设计不改变任何已发布接口、数据库结构或宿主设置；下文50%等条款按历史设计时点理解，当前需求以数据库为准。

## 1. 需求、事实与建议分层

| 层级 | 内容 | 不代表什么 |
| --- | --- | --- |
| 用户已确认需求 | R-010：上下文达到50%自动压缩；R-013：跨工具；R-014：首次使用确认配置；R-020/R-022：新任务先登记，尽量继续当前任务，冲突保留现场、只暂停受影响部分并问用户 | 这些能力已经实现 |
| 本轮权限 | U-031承接仅文档设计并要求范围内自动推进；其来源是续接摘要转述，逐字原文不可核验 | 新模型运行、首次runtime确认、真实库访问或产品验收 |
| 已发布协议 | [首次运行配置](../runtime-onboarding.md)已支持提案/确认/撤销/check；[项目协议](../project-database.md)负责计划与审计 | `check`已检查模型/凭据/调度/压缩有效性 |
| 文档事实 | 以下D编号引用已安装pi文档/示例，注明版本、语义与局限 | 当前主会话已加载/执行了这些接口 |
| 工程建议 | 下文接口、状态分类、去重、冲突控制和压缩策略 | 用户已经批准这些实现、策略降级或运行设置 |
| 未验证 | 安全暂停外部工具、跨宿主端到端、检查点覆盖、严格50%、热加载、模型可用性 | 可以将unknown自动改为supported |

U-031的本地决定保留`rawText:null`、`source:compacted_turn_context_summary`。未来入库须核对来源、revision与ID；本设计编号不是数据库分配。T-005保持未验收，U-029 A/B各一次额度耗尽；T-007只限合成静态样稿验收。最后真实库revision41/runtime1 pending均为历史，没有刷新。

## 2. 查证索引与能力清单

安装版本：`@earendil-works/pi-coding-agent@1.6.1`。文档路径均相对该安装包；完整路径、SHA-256、行范围及前段审阅/本段审阅/历史来源区别见本地`.pm/reports/host-integration-design/READING-MANIFEST.json`与`READING-NOTES.md`。哈希只绑定当前字节，不证明历史版本、理解或运行。未使用安装源码消除歧义，未调用SDK/CLI。

| 引用 | 文件与关注点 |
| --- | --- |
| D01 | `README.md`、`docs/cli-integration.md`、`docs/cli.md`：模式、最低Node、资源与信任 |
| D02 | `docs/json.md`、`docs/message-types.md`：JSONL、模型终态、事件、消息格式 |
| D03 | `docs/rpc.md`、`docs/rpc-commands.md`：请求响应、排队、中止、压缩、统计 |
| D04 | `docs/extensions.md`：事件生命周期、工具并发、context/compact、模式与session替换 |
| D05 | `docs/compaction.md`、`docs/settings.md`：阈值、canonical context、保留边界、失败 |
| D06 | `docs/sdk.md`、`docs/configuration.md`、`docs/security.md`：会话/资源默认副作用与权限 |
| D07 | `docs/sessions.md`、`docs/session-format.md`：持久化、树、压缩与恢复 |
| D08 | `docs/rpc-extension-ui.md`：RPC对话框与TUI降级 |
| D09 | `examples/extensions/subagent/{README.md,index.ts,agents.ts}`：示例进程编排，不直接移植 |
| D10 | `examples/extensions/custom-compaction.ts`：自定义摘要示例的注释/保留边界不一致 |
| D11 | `examples/extensions/trigger-compact.ts`：固定100000的上升沿示例，历史完整可见来源 |
| D12 | `examples/rpc-client.ts`、`examples/sdk/{01-minimal,10-settings,11-sessions,13-session-runtime}.ts`：历史已读小示例，只作参考 |

### 2.1 已文档化不等于已验证

| 能力 | pi文档可用机制 | 本项目结论 |
| --- | --- | --- |
| 启动独立上下文 | 一次性JSON进程、长驻RPC、SDK创建会话；pi本身不内置项目子任务调度器 | 本设计未运行；历史worker证明部分运行经历，不是新调度器验收 |
| 最终生命周期 | `agent_end`可随后重试/压缩重试/队列续接；`agent_before_settle`可追加工作；`agent_settled`最终通知 | 可设计事件门禁；具体接线未测 |
| 中途新输入 | steer在当前工具批后、followUp在agent结束后送入；RPC disposition为started/queued/handled | 接收/排队不等于完成、暂停或恢复 |
| 活动工具安全暂停 | 所选文档没有提供可证明保留任意外部工具现场的通用暂停协议 | `unknown`；abort、kill与SIGSTOP均不得替代安全暂停 |
| 手动压缩/钩子 | RPC compact、extension `ctx.compact`、session compaction事件 | 文档支持机制；本项目适配与50%有效性未测 |
| 用量观察 | `getContextUsage`、RPC `get_session_stats.contextUsage`、压缩元数据 | 估算/未知值，非实时精确token计量 |
| 跨宿主 | 宿主无关核心/文档协议可以复用 | 其它工具的生命周期/暂停/压缩仍unknown |
| 热加载与UI | `/reload`重建资源/runtime；RPC `hasUI:true`支持部分UI | 不证明当前会话已reload或用户已确认 |

D01要求pi Node22.19+；技能核心的已验收Linux x64 Node22.13.0/26.13.1范围不能替代它。这里不安装、升级或执行pi。

### 2.2 关键反例

- D01/D02明确JSON模式在模型error/aborted时不自动非零退出；不能由OS0推断成功。D03的`get_last_assistant_text`会跳过无文本失败轮次，也不能当最终结果。
- D09示例检查部分stopReason，但没有本项目的settled/READY/哈希门禁。选择的model字符串不证明实际每条响应使用该模型；D04的虚拟模型可路由到物理模型。
- D04工具开始按assistant源顺序，update可交错，结束按完成顺序，最终toolResult再按源顺序落入消息；用toolCallId/parentToolCallId关联，不凭相邻行。
- D03的abort可在队列残留时继续处理输入。clear_queue会丢弃输入，不得为了制造“暂停”而擅自清队列。
- D08的RPC `ctx.hasUI === true`不等于终端；TUI组件须检查`ctx.mode === "tui"`。notify、RPC成功响应、超时默认false都不是用户确认。
- D04的工具schema可能先转换参数；tool_call可修改参数且之后不重验。核心须严格校验实际收到的数据，但不能宣称因此核验了转换前的原始模型JSON。
- 文件范围、cwd、工具清单、信任提示、`--approve`均不是OS沙箱；`--offline`只禁止自动联网，不阻止一切网络/模型调用。嵌套工具/MCP和扩展覆盖需另审，不依赖工具名或hint作权限保证。

## 3. 分层架构与兼容边界（建议）

1. **业务核心**：现有runtime/project/workload等确定性协议不变；不认识pi事件，不直接spawn模型，不扩大`compaction.capability`含义。
2. **宿主无关编排层**：未来独立的JS模块校验任务包、授权引用、作用域、事件关联、结果分类、冲突与预算。现在仅定义数据契约，不新增export/CLI/表。
3. **适配层**：将已批准的宿主API/进程事件转为标准观察；只有这里可能依赖pi SDK。能力缺失以unknown/unsupported返回，禁止补造事件。
4. **宿主执行层**：拥有模型会话、工具运行、压缩、原始会话日志和进程生命周期；技能不写session JSONL、不创建第二个writer。
5. **主控验收层**：核对实现与独立测试的终态、范围、证据及失败，另行决定技术验收；验收、业务状态、Git交付三者分离。

建议首先实现纯JS协议与合成事件检查，再在单独授权下选pi一次性JSON适配做有限验证；长驻RPC/SDK是后续选择，不擅自把用户的`dispatchMode:host`改成external-cli。手工模式不支持自动调度时须如实报告，不降低R-010/R-022验收口径。

## 4. 宿主无关接口草案

以下名称是**未来契约建议，不是已有JavaScript API或新增数据库操作**。采用JSON可序列化、严格字段/枚举/大小界限；版本不支持时拒绝，不隐式纠正授权数据。

### 4.1 TaskEnvelope

| 字段组 | 必需信息与门禁 |
| --- | --- |
| identity | schemaVersion、taskId、runId、attemptId、role；同一runId重送只查询已有结果，不再启动；允许重跑必须新attempt及新授权 |
| source | 原始输入或可核验引用、requirements、decisionRefs；明确verbatim/summary来源；无法核实的授权阻止相关执行 |
| goal | 目标、接口、已确认事实、未决问题、非目标、验收命令与预期证据 |
| scope | 显式项目标识/cwd、可读/可写路径、外部副作用、工具/网络/数据库许可、不可改文件哈希 |
| runtime | 已确认runtime revision/config摘要、实际host/version、角色模型provider/id；不是凭据存储 |
| budget | 工具超时秒、进程超时毫秒、整任务秒、清理宽限秒、允许次数；不得继承旧任务额度 |
| independence | implementer/tester不同上下文；测试设计先于实现读取；只允许各自文件；主控不伪装独立测试 |
| outputs | 计划、设计、测试原始结果、发现、READY结构、证据manifest、阻塞报告位置；敏感原件只在本地 |

在技能最终用户首次使用时，先展示当前宿主/主控与角色模型/调度/50%能力声明，再按已有协议取得当前revision的真实确认。`RuntimeStore.check`只验证confirmed/revision/精确host；凭据就绪、实际模型、工具可达性、能力验证由适配层另做并记录，不能把已有check改成全能力验收。本轮开发授权、U-031自动推进、宿主project trust均不能充当这次确认。

授权撤销或配置/宿主/模型变化：不启动新的受影响动作；保存已运行状态，不自动cancel。重新propose/confirm之后再核对任务范围与能力。未来发现runtime仍pending时只停相关派工，不停不依赖它的合法文档工作。

### 4.2 AdapterObservation / CapabilityReport

- `hostId, hostVersion, mode, adapterVersion, runId, attemptId, sessionEpoch, sequence, observedAt`绑定观察来源。事件ID/sequence由适配层生成，原宿主ID并存；重复可去重、缺失/冲突标incomplete，禁止用顺序猜关联。
- 能力项单独记录`documented`、`runtimeVerification: not_run|passed|failed`、`availability: unknown|supported|unsupported`、证据引用与适用版本/模式。此为外部报告，不写入现有runtime schema；文档存在不提升availability。
- 操作草案：inspect（可能涉及宿主副作用，实施前明确）、dispatch（需全部门禁）、observe、requestBoundaryHold、requestResume、requestCancel、requestCompaction。取消是独立动作，未授权就不调用；unsupported不触发隐式替代。
- `requestBoundaryHold`只请求停止下一安全边界的调度；返回requested不表示暂停。只有证明无活动副作用且宿主承认hold及保留可恢复状态，才报告`held_at_boundary`；不宣称活动工具被冻住。
- 生命周期最小字段：开始/终止时间、实际响应模型集合与最终模型、最终stopReason、最终settled及aborted、是否还有运行工具/队列、进程exit/signal/timeout、协议完整性、终止原因与证据路径。
- 一次性进程须等OS关闭；长驻RPC单次run不可把“宿主还活着”视为失败或伪造exit0，应分开run终态和宿主进程状态。长驻模式必须另验明确run边界、请求隔离与无续接条件，否则不具备完整结果证据。

### 4.3 CompletionRecord：确定性分类

分类是编排观察，不增加项目计划的planned/in_progress/blocked/done/cancelled枚举，不自动写业务done。

| 条件 | 分类/处理 |
| --- | --- |
| 未获得当前授权、配置不符、能力缺失 | `not_started`或`blocked_capability`，不能偷偷派工 |
| provider安全/权限错误 | `provider_blocked`，保留原请求/错误；结束不是暂停；不循环重试/换模型/改写绕过 |
| 超时、cancel、OS信号 | `timed_out`/`cancelled`/`process_failed`；保留部分成果，不提交业务完成 |
| OS0但最终error/aborted/length或未知stopReason | `model_failed`或`incomplete`；旧成功文本不能覆盖新失败 |
| 只有agent_end、只有READY文件名、模型/settled/exit/证据缺一 | `incomplete`；可技术核对部分产物但不自称独立完成 |
| 生命周期正常但READY明确blocked/ready:false或有未闭合阻塞发现 | `completed_with_findings`，执行可结束，验收仍阻塞 |
| 所有终态、实际模型、READY内容、文件范围、命令实值/错误原因、hash均符合 | `completed_verified`，**仅候选具备验收条件，不自动productAccepted** |

有多个问题时记录全部reasonCodes，不能用某一绿计数覆盖其它失败。一次性完成门禁要求：本次最终assistant正常stop、应执行的工具已终止、匹配最终agent_settled且aborted:false、OS0且无超时/信号、模型符合批准、完整协议、READY结构与内容正确、所有预期产物及范围/哈希匹配。合法终止工具批的toolUse终态须另有专用契约；不能默认当stop。模型内部thinking/signature不进入公开报告。

JSONL建议用增量UTF-8解码、仅LF分行/去尾部CR；Unicode行/段分隔符属于字符串内容，不用Node readline按其它分隔符拆记录。持续消费stdout，stderr独立、有界输出并保留本地原件；截断、半条JSON、超大行、回压、重复/跨run事件列为未来故障用例。SHA-256用于完整性，不是身份认证。

## 5. 新任务、冲突与恢复（建议）

1. 新输入先登记计划/来源，不能先取消正在做的任务。当前无真实库授权时只作明确标记的文档待同步记录；这不等同已写计划库。
2. 依据TaskEnvelope的读写集、共享DB/会话、设置、发布目标等确定性检测潜在冲突；写写及依赖同一可变资源的读写都需审查。路径别名/符号链接/父目录写入保守处理；无法判断的自然语言范围逐项询问，不由模型臆造无冲突。
3. 无冲突且授权/资源允许：继续当前任务；新任务可等待或独立并行。并行是实现选择，不是默认无限派工；多进程共享写入需未来独立锁/隔离，pi单进程文件队列不覆盖任意bash/外部进程。
4. 有冲突：先阻止**新冲突动作**进入执行，保存受影响任务的范围、hash、最后可证实检查点、活动工具与队列；请求已验证的安全边界hold。无关任务继续。
5. 工具仍在运行且不支持安全暂停：报告`pause_unavailable`和“仍在运行/停止状态未知”，不能假报已暂停。不得用abort、SIGSTOP、kill、session切换、steer或clear_queue替代。由用户决定等待当前原子动作结束、授权取消，还是改变新任务范围；一次只问一个问题。无法控制的副作用列为阻塞，不能宣称冲突已经隔离。
6. 只有真实hold确认且无在途副作用后才显示`held_at_boundary`。继续前核对用户冲突决策、授权revision、工作区hash、未消费输入、资源/租约、宿主与模型、一次性去重记录；变动则停相关续接并重新规划。
7. 进程已经结束时只能启动另一个获批attempt，不能称live resume。保存会话resume可恢复上下文，但不恢复外部工具栈/事务，也不证明不会重复写入；启动后先核对已完成副作用，不重放历史batch。

**交接最小内容**：目标/范围、未决歧义、确认来源与摘要来源标记、完成与未完成清单、最后可靠终态、文件hash和证据引用、授权剩余额度、禁止动作、下一安全步骤。只写行动摘要，不输出内部推理链。

## 6. 宿主负责的50%压缩

R-010原始需求不降级为“接近满窗口”。下面是**待实现/待验证策略**；目前只能承诺如实报告能力缺口，不能宣称严格逐token或跨宿主已经达到50%。

### 6.1 计量与分母

- 分母W为本次实际模型有效contextWindow，不是maxOutputTokens、账单累计量或历史默认窗口。宿主/模型/窗口来源、时间、配置代次必须有证据；未知/非正/不安全整数拒绝计算。
- 建议目标阈值H=`ceil(W / 2)`；整数用量C首次满足`C >= H`时应在可控检查点申请压缩，包括初始样本已经超阈值，不只检测从低到高的上升沿。
- C必须同时带`measurementKind`（canonical_projection_estimate、last_usage_plus_tail_estimate、unknown等）、采样时点、当前分支/代次。保留估算标签；不能把缓存/输出/累计成本重复相加冒充实时上下文。
- D05原生检查用canonical projected context。D04 `getContextUsage`基于最近assistant usage与尾部估算；D03将RPC contextUsage概括为压缩/footer当前估算，但压缩后tokens/percent可为null。不能不加区分地视为同一精确输入；适配必须实测来源对应关系。
- 模型选择/窗口变化、新建/恢复/分叉/切换会话、压缩成功都建立新measurementEpoch；旧样本不得比较。恢复会话不一定发model_select，要在session_start初始化。虚拟路由的实际模型与窗口未知时，停止声称50%有效，要求明确策略，不能套用旧272000。

### 6.2 pi原生阈值候选与限制

D05记载原生条件`C > W - reserveTokens`。在**C/W均为可信整数且设置确已生效**的假设下，若希望从H触发，可取`reserveTokens = W - H + 1`。这只是阈值代数，不是输出预算配置建议或执行证明；须验证设置合法范围、保留预算、摘要空间和模型变化适配。

SYNTHETIC示例：W=272000，H=136000，reserve=136001；C=135999不触发，136000触发。W=101时H=51、reserve=51。当前`.pi/settings.json`保持不变，历史阈值实测不当成本次宿主验收。

D05还规定精确、区分大小写的`compaction.modelOverrides[provider/modelId]`：reserve/keepRecent各自按模型项→普通项→默认值回退，值须非负安全整数；匹配项或普通项非法报错，不因另一个值合法就忽略。全局/项目递归合并，全局模型项可优先于项目普通fallback；`enabled`仍全局。故未来必须核对**实际合并且按模型解析的设置**，不能只hash项目文件便宣称生效。在途压缩使用启动时捕获的模型/设置，模型切换仅影响后续检查；本轮没有读取用户全局配置或修改任意设置。

原生检查在新prompt前，以及工具结果进入上下文后的prepareNextTurn、需要下一轮时进行。终止工具批且无待续消息可跳过between-turn检查；大输出或生成中不会逐token检查。若用户要求严格在每个瞬间等于50%触发，当前文档机制不能证明满足，必须报告缺口，不能把检查点策略说成等价实现。

### 6.3 策略状态、重复触发与失败

建议状态仅用于适配器，不映射现有业务状态：`unknown → armed → requested → compacting → awaiting_fresh_measurement → armed`；错误进入`blocked`。每次观察按sessionEpoch/model/window/分支与测量代次关联。

- 启动/恢复后首个有效样本达到H即请求；无样本不当0。未知时保存有界交接、说明不能自动验证；没有额外权限不能擅自新开会话/调用摘要模型。
- 每个会话最多一个在途压缩；同一测量代次去重。原生自动压缩和自定义触发只能选一个策略所有者，避免竞态；并发用户手动compact需关联操作ID，不重复启动。
- 压缩申请与完成分开。成功需宿主保存compaction记录/完成事件、正确sessionEpoch/保留边界；只有notify或回调文本不够。`estimatedTokensAfter`是启发式估算，不是provider精确值；post-compaction用量null时不清零、不反复触发。
- 成功后等待新有效测量再判断；若明确仍达到H且没有下降，记录`ineffective_compaction`，暂停新的受影响自动续轮申请并报告，禁止压缩风暴。未知/尚未重新采样不自动判失败或成功减量。
- 模型窗口改变时使旧触发/完成回调失效；已在途压缩由宿主管理，先观察其终态，不自动杀掉或把旧结果关联新模型。新确认/能力核对完成后重新武装。
- provider错误、用户中止、超时、取消钩子、摘要过大或保留边界不合法都不得记压缩成功；原上下文/错误保留，不改session文件补救。不得自动换摘要模型或无额度重试。
- 若宿主不能阻止下一轮安全继续，明确报告`automatic_continuation_control: unknown`，不能假装已hold。与压缩无关的其它任务继续。

### 6.4 摘要保留与不采用的示例策略

摘要应保留：目标/确认来源及原文缺失标志、范围/禁止动作、计划与实际状态、失败/未决问题、证据引用/hash、已耗尽额度、下一步安全门禁。源码/大日志按需读，不把全部内容塞入摘要；只记录ReAct行动摘要和PDCA证据。宿主序列化会省略thinking并将每条tool result截至2000字符，故完整读档证词/结果文件须另有本地有界证据。摘要不是新授权，不用转述补造用户原话。

D11示例固定100000、turn_end上升沿，首样本已超限不触发、unknown不更新基线，**不是50%策略**。D10头部声称丢弃全部旧轮次，但返回`preparation.firstKeptEntryId`且末尾注释描述保留近期消息；不能当retain-none已验证实现，也不采用其中Gemini选择或失败fallback。自定义摘要改变保留策略属于后续明确范围，不在本次实施。

## 7. 安全、资源与证据

- 所有外部调用由宿主拥有；子任务是协作约定，不是沙箱。未来执行需最小权限/明确工具可达性、独立临时工作区、进程/网络边界另验；不作安全认证承诺。
- 不读取/输出凭据，不运行打印key的命令，不上传DB、原始session/日志。不以项目trust替代用户操作批准，不从示例复制自动commit/share行为。
- 只通过已授权的生命周期API观察会话；不直接编辑/加载真实JSONL补状态。SDK默认可能发现配置、认证与持久化会话，不能把创建SDK对象当无副作用探针。
- 使用参数数组而不是把用户文本拼成shell；cwd/目标路径显式验证。环境变量不打印；受控子命令复制环境仅移除既定四个Node选项变量，额外隔离策略另行批准。
- 单位写入字段名与校验：bash工具timeout秒，Node spawnSync timeout毫秒，整任务与清理预算单独计入。保留`A-TOOL-TIMEOUT-UNIT-001`，短执行时间不能修复错误看门狗。
- 证据清单记录产物字节hash、命令版本/参数/超时单位/exit/signal/输出判定、终态与作用域。公开报告仅结论和必要元数据，本地原件不随Git发布。
- 不能用旧107/152、HTML8或静态设计检查拼接出从未执行的全仓结果。没有独立26/全153，本轮不运行`verify-after-B-unused.mjs`。

## 8. 后续验收矩阵（未执行）

| 组 | 必须覆盖 | 完成门禁 |
| --- | --- | --- |
| H01 授权/配置 | pending/revoked/stale/不同host、首次确认、摘要非原话、模型变化 | 无授权零dispatch，旧确认不复用 |
| H02 协议/终态 | OS0+error、只有agent_end、缺settled、READY false/hash错、actual model不符、超时/信号 | 原因精确，绝不误判completed_verified |
| H03 事件/流 | UTF-8切块、LF/CR、Unicode分隔符、半条JSON、重复/交错/缺失/跨run、stdout回压/上限 | 关联正确、无丢失伪完成、资源收尾 |
| H04 新任务/冲突 | 不相交/读写重叠、别名/共享DB/配置、外部工具正在写、队列残留 | 先登记、只hold受影响部分；不自动abort/清输入 |
| H05 恢复/去重 | 重送runId、进程死亡、旧session、文件变化、授权撤销、作用域变化 | 不双执行/不重放batch；无法安全恢复就阻塞 |
| H06 压缩数学 | 奇偶窗口、等于阈值、初始超限、unknown、非法数值、模型窗口变化 | deterministic计算；不是宿主触发验收 |
| H07 压缩宿主 | 原生/手动/失败/中止、初始高用量、工具大输出、无续轮例外、测量null、并发、重复/无效压缩 | 真实完成证据、检查点延迟与估算标签、未支持不标成功 |
| H08 生命周期/UI | TUI/RPC/JSON/print、RPC超时/取消、reload/替换旧ctx失效 | 不伪造确认、不复用旧绑定、不把saved resume当pause |
| H09 范围/独立性 | 实现/测试不同上下文、只写授权文件、旧契约不变、清理/坏例 | 主控复核；OS/模型/产物/证据同时过关 |
| H10 其它宿主 | 每目标host/version的等价接口、真实确认/终态/压缩与暂停证明 | 逐个报告，未测宿主保持unknown |

本轮仅允许文档/link/hash/whitespace核对及标明SYNTHETIC的阈值表校算，不执行H01–H10的适配器/宿主测试。纯公式检查不会升级capability。

## 9. 待定事项与下一阶段边界

**不是需要重问的事项**：宿主设计方向、Q014、HTML授权、R-010的50%目标和冲突原则均已明确；U029额度不会因本设计恢复。

**工程待验证**：真实检查点覆盖与时延、实际窗口映射、原生配置有效性/热加载、活动工具协作hold、安全恢复、事件流完整性、多宿主API与资源隔离。未验证不阻碍文档交付，但阻止相应功能验收。

**推荐下一阶段，尚未授权**：先做宿主无关JS数据契约/结果分类/合成事件状态机及独立测试。由两个独立`openai-codex/gpt-5.6-sol`上下文实现与测试，冻结任务包/读写范围/验收命令/次数预算后才派工。仅合成数据与本地纯逻辑检查；不导入或加载pi适配器、不调用宿主业务会话、不读SQLite/真实库、不改宿主设置、不重试台账、不发布。开发worker模型请求与未来被测业务模型请求明确分开。

该阶段须另获用户执行授权；此处仅提出范围，不编号数据库任务、不启动子智能体。之后pi接线/模型请求/安全暂停探测、真实库同步、runtime确认、其它宿主和Git交付仍分别有门禁。遇到真正依赖才逐项问，不一次堆叠所有选项。
