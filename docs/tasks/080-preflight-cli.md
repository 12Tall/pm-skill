# T-080：纯数据协议的只读预检CLI

| 项 | 契约 |
| --- | --- |
| 计划 | `E-PREFLIGHT-CLI`；范围来源`U-GAPS-PHASE1-OK-20261209` |
| 设计 | [补齐设计§7](../designs/079-capability-completion.md#7-建议f给纯api加薄cli不扩大其权限) |
| 目标 | 把4个已交付的纯数据协议模块以薄CLI暴露，原API实现和契约不变 |
| 类型 | 普通功能；不写计划库、不执行宿主动作；日历口径待确认不阻塞本项 |
| 非目标 | 真实证据文件核验、身份认证、产品验收、调度/暂停/压缩、模型调用、JSON中的命令执行或路径读取 |
| 技术 | JavaScript ESM，Node ≥22.13.0，无新增依赖、无核心pi SDK导入 |

## 命令与输入

```text
node src/preflight-cli.js --help
node src/preflight-cli.js <inventory|handoff|host|expert> --action ACTION --file FILE
```

| 参数 | 规则 |
| --- | --- |
| 位置 | 恰好1个类别；两个选项可交换次序；`--action`、`--file`均必需且只能各出现一次 |
| 帮助 | 只有单独`--help`合法；输出单行JSON，列出所有类别、动作、语法、边界及退出码 |
| 拒绝 | 空命令、未知类别/动作/选项、重复选项、缺值、额外位置参数、混用帮助、`--x=y`、stdin隐式输入 |
| 校验时机 | 先完整检查CLI参数/动作，再打开输入文件 |
| 文件 | 显式相对/绝对本机普通文件，最多4 MiB（含）UTF-8；允许UTF-8 BOM，不支持Markdown围栏；路径不能是空白或含NUL |
| 文件读取 | 只打开这一个数据文件；拒绝最后一级符号链接、目录和其它非普通文件。可使用`O_NOFOLLOW`/`O_NONBLOCK`及文件描述符身份核对；读取总量最多上限+1字节，不因文件增长而无界读取 |
| 路径边界 | 不宣称父目录别名或系统级权限隔离；本CLI不是操作系统沙箱 |
| 多参数封套 | 下表列出的多参数对象必须恰好包含列出的自有字段；缺字段/未知字段/非对象/数组/错误形状拒绝；单参数输入原样交给既有验证器 |

## 路由与退出码（冻结）

stdout直接输出下表函数的返回值，**不包新外壳、不删改结果字段**；例如digest返回JSON字符串，而不是裸字符串或伪造的验收对象。

| 类别 | `--action` | JSON文件内容 | 调用 | 退出码0的条件；其余合法结果为2 |
| --- | --- | --- | --- | --- |
| inventory | `validate` | 原inventory输入 | `validateEvidenceInventory(value)` | 返回即0，仅结构校验 |
| inventory | `assess` | 原inventory输入 | `assessEvidenceInventory(value)` | `status === "consistent_by_declaration"` |
| handoff | `draft` | Binding | `createHandoffDraft(binding)` | 返回即0；草稿不意味着已就绪 |
| handoff | `validate` | 完整交接输入 | `validateHandoffDeclaration(value)` | 返回即0，仅结构校验 |
| handoff | `assess` | 完整交接输入 | `assessHandoffDeclaration(value)` | `status === "consistent_by_declaration"` |
| host | `validate` | task envelope | `validateTaskEnvelope(value)` | 返回即0，仅结构校验 |
| host | `start` | `{envelope, gate}` | `evaluateStart(envelope, gate)` | `allowed === true` |
| host | `run` | `{envelope, events}` | `reduceRun(envelope, events)` | `status === "completed_verified"`；仍只是声明 |
| host | `conflict` | `{activeEnvelopes, incoming}` | `assessConflict(activeEnvelopes, incoming)` | `classification === "none"` |
| host | `hold` | 原observation | `assessHold(value)` | `status`为`not_required`或`held_at_boundary` |
| host | `compaction-legacy` | 原events数组 | `reduceCompaction(value)` | `phase`不是`unknown`/`blocked`且`decision`不是`unavailable`/`blocked` |
| expert | `validate` | 原request | `validateExpertRequest(value)` | 返回即0，仅结构校验 |
| expert | `digest` | 原request | `expertRequestDigest(value)` | 返回即0；摘要不是认证 |
| expert | `modules` | `{request, catalog}` | `assessExpertModules(request, catalog)` | `status === "consistent_by_declaration"` |
| expert | `use` | `{request, decision, environment}` | `evaluateExpertUse(request, decision, environment)` | `status === "eligible_by_declaration"` |

| 结果 | stdout | stderr | 退出码 |
| --- | --- | --- | --- |
| 帮助/结构校验/草稿/摘要/上述通过结果 | 一行JSON加LF | 空 | 0 |
| 合法但不满足上述条件 | 原评估结果，一行JSON加LF | 空 | 2 |
| 参数/读取/UTF-8/JSON/闭合封套错误 | 空 | 一行`{"error":{"code":"INVALID_ARGUMENT","message":"…"}}`加LF | 1 |
| 底层API明确`INVALID_ARGUMENT`/`INVALID_STATE` | 空 | 相同code，固定通用message，不透传API原message | 1 |
| 非预期异常 | 空 | `INTERNAL_ERROR`，固定通用message | 1 |

错误信息不得包含输入正文、路径、文件内容、堆栈或底层异常详情。`--help`、正常结果、错误各只有一个JSON输出，不打印调试日志。

## 必须维持的边界

| 边界 | 验收要点 |
| --- | --- |
| 薄封装 | 直接复用4个模块；不复制其业务判断，不新增执行网关或旧schema字段 |
| 仅一份输入文件 | 不读取声明的manifest、ready、模块、resource等路径；不调用`ux-task`的资料读取功能 |
| 无动作 | 不写文件/库，不spawn子进程，不调用宿主、模型、Git或网络；测试工具创建合成夹具不等于CLI有写副作用 |
| 保守声明 | `effects:[]`、`productAccepted:false`、`filesRead:false`等底层结果完整保留；未提供这些字段的API不臆造字段 |
| `filesRead:false` | 指未读取声明中的证据文件；CLI确实读取了用户指定JSON，帮助和指南须区分 |
| 压缩兼容 | `compaction-legacy`只暴露历史v1 50%纯数据重放；帮助、指南明确不是当前70%/每session≤5次控制，不能改旧API或当前配置 |
| UX兼容 | 不改已有`ux-cli.js`；新入口只暴露其未提供的底层纯数据协议动作，不调用真实专家 |
| 文档 | README/SKILL及4模块指南更新入口，移除本项已不适用的“仅API”；声明预检仍不能当真实执行许可 |

## 文件范围与分工

| 执行者 | 可写文件 |
| --- | --- |
| 主控 | 本契约、设计中的阶段说明、验收后的测试入口说明、本机计划与生成的`PROGRESS.md`；验收后集成获准文件，不代写产品代码/独立测试 |
| sol实现（新上下文） | `src/preflight-cli.js`、`test/preflight-cli.test.js`、`docs/preflight.md`、`README.md`、`SKILL.md`、`docs/evidence-inventory.md`、`docs/handoff-declaration.md`、`docs/host-protocol.md`、`docs/expert-use.md`、`docs/testing.md` |
| sol独立测试（另一新上下文） | 只写`test/preflight-cli-acceptance.test.js`，不改实现/已有断言；可读取冻结契约、最终候选和既有接口，不读取实现者对话 |
| astra审查（经pi，新上下文） | 只读本项diff、冻结契约及直接调用的4个模块/相关测试；不写文件 |

所有子任务禁止读真实`.pm`数据库/会话/日志/凭据，禁止再派子智能体、修改宿主设置、commit/push或联网实测。临时测试数据只用新建合成目录；不清理无关文件。文件约束是协作约定，具体沙箱另由headless提供。

## 验收命令与场景

以下文件由本任务新建后才可运行；在干净已审查基线叠加获准候选的独立目录中执行。

```sh
node --check src/preflight-cli.js
node --test --test-reporter=tap test/preflight-cli.test.js test/preflight-cli-acceptance.test.js
node --test --test-reporter=tap test/evidence-inventory.test.js test/evidence-inventory-acceptance.test.js test/handoff-declaration.test.js test/handoff-declaration-acceptance.test.js test/host-protocol.test.js test/host-protocol-acceptance.test.js test/expert-use.test.js test/expert-use-acceptance.test.js
node --test --test-reporter=tap test/evolved/*.test.js
npm test
```

| 层次 | 必须覆盖 |
| --- | --- |
| 15条路由 | 每条至少一个合法输入，与直接API深比较；所有评估类覆盖0/2边界，错误返回1 |
| 参数 | 选项次序、相对/绝对与中文空格路径、帮助、缺/重复/未知/多余参数、非法动作在读文件前拒绝 |
| 数据 | 无效JSON/UTF-8、围栏拒绝、未知/缺失封套字段、无强制类型转换、文件不存在/目录/最后一级链接/超大文件 |
| 输入读取 | 上限及上限+1、非普通文件不阻塞；能证明有界读取的本地夹具或代码核对；不访问真实敏感路径 |
| 输出 | stdout/stderr互斥、单行JSON、原API字段和状态保留、错误不回显合成敏感标记/路径 |
| 无效果 | 声明中的路径不存在仍按声明评估；合成项目文件不变、不新增库，不读取声明路径、不派工 |
| 兼容 | 旧API及`ux-cli`不改、默认回归与受影响纯函数套件通过、真实能力说明没有扩大 |

| 门禁 | 要求 |
| --- | --- |
| 运行版本 | 精确Node 22.13.0、26.13.1；不将Linux测试说成Windows/macOS已验证 |
| 独立性 | 实现正常完成并核对范围后才交另一sol写独立测试；主控复跑，不只采信自报 |
| 审查 | astra首轮只看本任务与直接调用；最多3轮，后续只看修复；按仓库规则处理严重程度，证实缺陷由sol先失败测试后修复 |
| 输出 | 子智能体最终列出改动文件、版本/命令/计数、失败与未测、阻塞、是否完成；不能仅凭进程exit0验收 |
| 阻塞 | 报告具体契约冲突/无法通过项；不擅自放宽断言、改接口或扩大文件范围。主控保留现场，只暂停受影响部分 |
| 交付 | 本轮不自动commit/push；若后续交付，须先审查验收并刷新`PROGRESS.md`；计划库不上Git |
