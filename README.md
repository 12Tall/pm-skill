# pm-skill

项目 / 计划管理技能：JavaScript CLI + 每项目一个SQLite。

```mermaid
flowchart LR
  U[用户原话] --> Q[逐项澄清] --> T[计划树] --> W[工作量确认] --> V[验收与证据] --> P[进度]
  T --> H["无头子智能体（可选）"] --> V
  DB[("目标项目/.pm/project.sqlite")] --- Q
  DB --- T
  DB --- V
```

| 我要… | 看 |
| --- | --- |
| 安装并开始 | [上手指南](docs/getting-started.md) |
| 让智能体加载 | [SKILL.md](SKILL.md) |
| 开发本仓库 | [本项目自管理](#本项目自管理)、[AGENTS.md](AGENTS.md) |

## 现在能做什么

| 能力 | 入口 | 边界 |
| --- | --- | --- |
| 运行配置：提案、确认、撤销、检查 | [运行配置](docs/runtime-onboarding.md) | 不验证模型可用性，不自动判断任务类型 |
| 零依赖stdio MCP：查询项目、受限写入、读取已确认运行配置 | [MCP服务](docs/mcp.md) | 不提供建档、运行配置确认、恢复或结构升级 |
| 按8种任务类型选择模型、强度或登记命令 | [任务模型](docs/task-models.md) | 首次推荐`recommended`（任意宿主免重配），也可选`team/current`，逐类确认；agent命令无本工具沙箱 |
| 建档；保存原话、事实、澄清 | [项目数据与CLI](docs/project-database.md) | 必须指定目标项目；无全局库 |
| 计划树、状态/证据门禁、原子变更、简报 | [项目数据与CLI](docs/project-database.md) | 父子 ≠ 依赖；来源字段 ≠ 身份认证 |
| 计划树生成Markdown或终端树形表格 | [树形表格](docs/tree-table.md) | 只读文字；Markdown不能折叠 |
| 生成并检查可随仓库提交的进度快照 | [仓库进度快照](docs/progress-file.md) | `PROGRESS.md`不是备份；计划库仍是唯一真源 |
| 依赖持久化/编辑：可开始、在等谁、影响谁 | [保存依赖](docs/project-database.md#保存依赖) | 来源须明确；不自动派工或排期 |
| 负责人：每人的任务与点数、谁都没领的任务 | [负责人](docs/project-database.md#负责人) | 文字标签；不是账号、权限或派工 |
| 给计划叶子建议任务类型、一次登记唯一建议、预览任务说明并派工 | [按计划任务派工](docs/node-dispatch.md) | `kind-suggest`只做关键词对照；用户同意并保存真实输入后才可用`kind-apply`，多个或零个候选仍用`kind.set`指定 |
| 宿主智能体按语义提出任务类型，代码校验、预览，用户确认后一次写入 | [语义提案](docs/node-dispatch.md#语义提案) | 不调用模型；未确认不写；范围内叶子变化后提案作废 |
| 计划范围与基线对比：新增、移除、修改、点数变化 | [范围对比](docs/scope-baseline.md) | 基线是你选的备份；不预测日期 |
| 剩余天数预测：50%、85%、95%把握 | [预测](docs/forecast.md) | 按过去每天完成的点数估算，不是承诺；历史太少不给结果 |
| 需求追踪：一条输入影响了什么、哪些输入没被用到 | [需求追踪](docs/trace.md) | 只看明确的引用；不判断需求是否完成 |
| 收件处置：每条用户需求是待处理、纳入还是搁置 | [收件处置](docs/intake.md) | 只记录处置；不自动建任务，不改变进度分母 |
| 问题/风险台账：登记、关联任务、查询、显式关闭 | [问题/风险台账](docs/ledger.md) | 来源须真实；台账不计点，关闭不自动改变任务 |
| 证据核验：任务绑定到提交里的文件，以后查出变化 | [证据核验](docs/evidence-binding.md) | 真实读取Git；只说明有没有变，不说明测试通过或任务完成 |
| 显式v1依赖图的只读拓扑与下游影响查询 | [`dependencies` / `impact`](docs/project-database.md#只读依赖与影响查询) | 每次传入图文件；不持久化、不推断父子边、不排期或预测 |
| ├─&nbsp;一般边界 | 同上 | 不排期或预测 |
| └─&nbsp;带`--file`的查询 | 同上 | 不保存依赖、不推断计划父子边，也不提供排期或执行决策 |
| 叶子1/2/3/5/8点，汇总进度 | [工作量与进度](docs/workload.md) | 验收后才计完成；缺权重不给百分比 |
| 计划树导出为离线网页：状态、筛选、详情 | [HTML任务视图](docs/html-view.md) | 只读快照，不自动刷新 |
| 合成静态 HTML 样稿（历史） | [打开说明](docs/html-demo.md) | 仅合成静态示例；真实计划数据使用[HTML任务视图](docs/html-view.md) |
| Git提交的文件结构导出为离线网页：大小、类型、筛选 | [HTML仓库视图](docs/repo-view.md) | 不含文件内容；默认不含未提交的文件 |
| 按本地工作周或自定义工作日历自动生成日期的离线甘特网页：实际与估算、筛选 | [甘特网页](docs/gantt-view.md) | 自定义模式沿用排期结果中的依赖、负责人和并行位置；只读，不写回计划库 |
| 按本地工作周或自定义工作日历、依赖、负责人和并行位置估算开始与结束 | [排期](docs/schedule.md) | 支持节假日、自定义工时、个人时区与日历；只读、不派工、不是承诺 |
| SQLite表结构导出为离线ER网页：外键、筛选 | [数据库ER网页](docs/er-view.md) | 只读结构，不含行数据；文件由你指定 |
| 计划数据库的备份、检查、恢复 | [备份与恢复](docs/backup.md) | 手动运行；不加密、不上传；恢复不删除旧库 |
| 计划数据库结构版本检查与升级 | [结构版本升级](docs/schema-upgrade.md) | 当前仅v1、没有升级步骤；真正升级须用户同意并先关闭其它使用者 |
| 安装、更新、回滚技能目录 | [安装、更新与回滚](docs/install.md) | 本机操作；保留上一版；不联网、不发布 |
| 无头子智能体 | [使用说明](docs/headless.md) | 任意命令、时限、并发、多任务、循环 |
| ├─&nbsp;解析与控制 | 同上 | 按已确认`kind`或已登记计划节点解析；`run`/`jobs --control-dir`与`control status/hold/resume` |
| ├─&nbsp;队列与并行 | 同上 | 运行中插入任务与冲突检查；有余量时自动并行 |
| ├─&nbsp;Linux暂停 | 同上 | `run`/`jobs --control-dir`与`queue`可冻结任务进程范围 |
| ├─&nbsp;cgroup | 同上 | 显式追加已委派的`--cgroup-root`可覆盖改session的后台成员 |
| ├─&nbsp;非Linux | 同上 | 仅支持`jobs`/`queue`未启动保持 |
| └─&nbsp;边界 | 同上 | 未传`--control-dir`保持原行为；见[暂停限制](docs/headless.md#暂停限制)；`via: agent`无本工具沙箱 |
| 可选的Claude只读顾问：预览、同意、调用一次 | [使用说明](docs/claude-advisor.md) | 2026-12-08已在Linux x64、Claude Code 2.1.339、`claude-sonnet-5-5`上真实核验一次`reviewer`；限制见文档 |
| pi按模型窗口设置70%压缩点；pi、Antigravity CLI与Claude Code每session最多5次真实压缩、现场保存与恢复 | [使用说明](docs/compaction-limit.md) | pi用设置命令与扩展；Antigravity与Claude Code用项目命令钩子；均由用户决定是否启用 |
| 宿主协议、UX专家使用协议 | [宿主协议](docs/host-protocol.md)、[UX协议](docs/expert-use.md) | 经[预检CLI](docs/preflight.md)或API；只检查给定的声明；不派工、不调用专家或模型 |
| UX任务：按请求装配提示、检查专家的回复 | [UX任务](docs/ux-task.md) | 不调用模型；须有用户决定；结果只是建议 |
| 证据清单声明预检 | [清单](docs/evidence-inventory.md)、[预检CLI](docs/preflight.md) | 只读一份JSON；不读声明的真实文件，不批准执行 |
| 交接声明预检 | [交接声明](docs/handoff-declaration.md)、[预检CLI](docs/preflight.md) | 只读一份JSON；只检查给定声明，不读声明的真实文件，不批准产品 |
| 改进前后对比预览 | [预览CLI/API](docs/improvement-preview.md) | 已审阅JSON→Markdown/JSON；不核验、不打包、不发布 |

## 还不能做什么

| 补齐设计 | 内容 | 状态 |
| --- | --- | --- |
| [设计文档](docs/designs/079-capability-completion.md) | 基线9行缺口的方案、验收条件与建议顺序 | 以下表为准 |
| A | 日历 | 已实施 |
| B | 语义类型提案，有限交付 | 已实施 |
| C1 | 共享运行控制器，[T-086](docs/tasks/086-shared-run-control.md) | 已实施 |
| C2 | Linux cgroup v2，[T-087](docs/tasks/087-cgroup-v2-pause.md) | 已实施 |
| F | 只读预检CLI | 已实施 |
| 其余（含C3） | — | 尚未实施 |

| 类别 | 能力 / 范围 | 现状 |
| --- | --- | --- |
| 已实现 | 节假日、自定义工时、个人日历 | [排期](docs/schedule.md#自定义日历)与[甘特网页](docs/gantt-view.md)均支持；甘特统一按顶层时区显示 |
| 有限 | 按语义理解任务 | 提案由宿主智能体给出，须用户确认，不保证判断正确；[关键词建议](docs/node-dispatch.md#关键词建议只读)仍不理解否定 |
| 已实现 | Linux cgroup v2强化暂停（C2） | 使用用户已委派目录 |
| ├─&nbsp;入口 | `run`/`jobs --control-dir --cgroup-root DIR` | — |
| ├─&nbsp;入口 | `queue start --cgroup-root DIR` | — |
| └─&nbsp;严格校验失败 | `CGROUP_UNAVAILABLE` | 不降级、不提权 |
| 未实现 | 非Linux的运行中暂停；合作式暂停（C3） | 非Linux仅支持`jobs`/`queue`未启动保持 |
| 已知限制 | 暂停与cgroup边界 | [暂停限制](docs/headless.md#暂停限制) |
| ├─&nbsp;C1 | 后台程序 | 未启用C2时，脱离后代且换session的后台程序不冻结 |
| ├─&nbsp;cgroup | 安全 | 不是同UID恶意进程安全沙箱；外部永久撤销权限时不能保证解冻 |
| └─&nbsp;agent | 网络 | 连接可能断开；除Claude Code一次外未逐一实测 |
| 未实现 | pi、Antigravity CLI、Claude Code以外宿主的压缩上限 | 使用者可按[扩展说明](docs/compaction-limit.md#扩展到其它宿主)自行适配 |
| 未测 | Antigravity CLI 1.5.26–1.5.28 | [自动发现、派工、队列暂停](docs/runtime-onboarding.md#自动发现与派工2026-12-09)因429未测 |
| ├─&nbsp;压缩 | 同上 | [70%实际触发、新session使用现场继续](docs/compaction-limit.md#限制)未测 |
| └─&nbsp;MCP | 1.5.28 | 启动、握手、14个工具已通过；实际工具调用因429未测，见[MCP实测](docs/mcp.md#实测2026-12-11linux-x64合成项目) |
| 未测 | 系统 | 验证Linux x64与Windows核心范围，精确Node.js 22.13.0、26.13.1；macOS见[运行要求与验证范围](#运行要求与验证范围) |
| 未测 | 其它宿主 | Codex及pi、Claude Code、Antigravity CLI以外宿主见[未测范围](docs/runtime-onboarding.md#未测范围) |

| 压缩需求（宿主适配） | 已确认的值 |
| --- | --- |
| 触发阈值 | 70%；pi按每个模型的上下文窗口计算，未知窗口会单独标记 |
| 每个session上限 | 自动 + 手动 ≤ 5次 |
| 计数 | 普通对话不清零；新session归零 |
| 达到上限 | 提醒新开session，保存恢复现场 |
| 现状：pi | 提供`hosts/pi/compaction-settings.js`写项目设置 |
| ├─&nbsp;pi验证 | 本仓库历史真实pi进程 + 假模型验证272000窗口在190400自动触发、第6次取消 |
| ├─&nbsp;Antigravity | 需按说明合并钩子并用70%环境变量启动 |
| ├─&nbsp;Claude Code | 需按说明合并项目钩子 |
| ├─&nbsp;Claude Code 2.1.339 | 在Linux非交互模式实测第6次取消与新session恢复 |
| └─&nbsp;Claude Code 2.1.340 | 在Linux交互界面手工核验手动压缩第6次取消与新session恢复提示 |

## 开始使用

```mermaid
flowchart LR
  A[已审查的提交] --> B[干净的技能目录] --> C[宿主加载SKILL.md] --> D[指定目标项目]
```

| 宿主 | 加载方式 |
| --- | --- |
| pi | `pi --skill /绝对路径/pm-skill/SKILL.md` |
| 支持技能的其它工具 | 按其规范加载整个目录 |
| 不支持自动发现的工具 | 让它读取`SKILL.md`，使用相同CLI |

| 路径 | 指向 |
| --- | --- |
| 脚本路径 | **技能安装目录** |
| `--project` | **被管理的项目** |

对智能体这样说：

> 请管理 `/绝对路径/我的项目`。先核实项目名称、目标和现有记录，逐项澄清需求；任何模型调用和工作量建议先按技能规则确认。

不经智能体手动试一次（临时目录，存原话 → 建任务 → 看进度）：

```sh
S=/绝对路径/pm-skill/src; P=$(mktemp -d)
node $S/project-cli.js init --project $P --name 试用 --objective 熟悉流程
cat > $P/.pm/b1.json <<'EOF'
{"expectedRevision":1,"actor":"me","reason":"第一条需求","changes":[
 {"op":"input.add","id":"U-1","kind":"user","text":"做一个待办CLI","source":"手动试用"},
 {"op":"node.add","id":"P-1","title":"待办CLI","inputId":"U-1"}]}
EOF
node $S/project-cli.js apply --project $P --file $P/.pm/b1.json
node $S/progress-cli.js show --project $P
```

批次字段见[SKILL.md](SKILL.md#每轮需求与计划管理)。

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as 智能体
  participant D as 项目数据库
  A->>D: 读取现有项目（不覆盖）
  A->>U: 先推荐recommended（可选team/current），再逐类展示8项
  A->>U: 使用agents时逐条原样展示命令
  U->>A: 明确确认
  loop 每轮
    U->>A: 需求原话
    A->>D: 保存原话
    A->>U: 一次一个澄清问题
    A->>D: 原子应用计划
    A->>D: 回读核对
  end
  U->>A: 确认工作量
  A->>D: 验收通过后记录完成
```

| 第3版边界 | 说明 |
| --- | --- |
| 多宿主 | 全部列入`hosts`；新增宿主须重新提案并确认 |
| `current` | 技能不知道也不能切换当前模型；`write`、`test`、`confirm`仍须会话隔离 |
| 自定义命令 | 会写入计划库并可能进入备份；不要放密钥；`{prompt}`可能出现在进程参数中，stdin可避免 |
| 支持程度 | pi与Claude Code只按现有记录说明；其它智能体可配置但未实测 |
| 兼容性 | 旧技能读不了v3；v3配置本身不会自动启用任何宿主的压缩适配 |

## 运行要求与验证范围

| 项 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0，无需`npm install`，不依赖pi SDK |
| 已验证 | Linux x64，精确版本22.13.0与26.13.1 |
| Windows CI | 核心范围（计划库CLI、MCP、备份恢复、文档、进度）在22.13.0、26.13.1通过；无头暂停、沙箱、cgroup仅Linux，见[CI矩阵](docs/ci-matrix.md) |
| 其它系统/版本 | 未验证 |

### 跨宿主限定流程（2026-12-08）

| 项 | 结果 |
| --- | --- |
| 共同条件 | Linux x64；Node.js 26.13.1；技能提交 `4ef372f`；合成项目；沙箱；打印模式 |
| 共同通过范围 | 显式加载技能、创建项目、确认运行配置、保存 1 条请求、1 个问题和 2 个任务，并在新上下文只读恢复 |
| pi | 1.8.0；`/skill:pm-skill`；`gpt-5.6-sol`；首轮未通过（请求自相矛盾，且一条验收过严）；启动前修正这两处后第二轮通过 |
| Claude Code | 2.1.337；`/pm-skill`；`claude-sonnet-5-5`；首轮通过 |
| 本轮未验证 | 交互式 UI、自动技能发现、派工、Claude Code 压缩、Codex 与其它宿主、Windows、macOS；此后的核验见[自动发现与派工](docs/runtime-onboarding.md#自动发现与派工2026-12-09) |

各行是当时版本的历史结果，不能相加，也不代表当前工作区：

| 范围 | 结果 | 报告 |
| --- | --- | --- |
| T004兼容性 | 107项 | [004](docs/reports/004-node-compatibility.md) |
| T013证据清单 | 限定验收 | [013](docs/reports/013-evidence-inventory.md) |
| 固定包`8b47fe6`及核心流程 | 两版Node各12/12，有覆盖限制，非整技能验收 | [018](docs/reports/018-skill-bundle.md)、[019](docs/reports/019-skill-journey.md) |
| T021测试入口 | 两版Node：默认173/173、专项9/9、旅程12/12 | [021](docs/reports/021-test-entrypoints.md) |
| T022离线预览 | 两版Node：自测20/20、独立16/16、联合36/36 | [022](docs/reports/022-improvement-preview.md) |
| T026/T027无头与自进化 | 两版Node：99/99 | [契约026](docs/tasks/026-headless-evolution.md)、[027](docs/tasks/027-general-headless.md) |
| T029压缩上限 | Node 26.13.1：51/51；22.13.0：48/51，其余3项需启动pi 1.8.0，它在22.13.0上无法启动 | [契约029](docs/tasks/029-compaction-limit.md) |
| T030网页（提交`ac90ec0`） | 两版Node：36/36 | [契约030](docs/tasks/030-html-task-view.md) |
| T031网页（提交`ac90ec0`） | 两版Node：37/37 | [契约031](docs/tasks/031-html-repo-view.md) |
| T032备份恢复（提交`ac90ec0`） | 两版Node：49/49 | [契约032](docs/tasks/032-backup-restore.md) |

| 测试命令 | 内容 | 前提 |
| --- | --- | --- |
| `npm test` | 固定默认回归 | 已审查提交的干净导出 |
| `npm run test:entrypoints` | 测试入口 | 同上 |
| `npm run test:journey` | 使用流程 | 另需显式包路径与全新合成根 |
| [无头与自进化测试](docs/evolution.md#测试) | 六个文件 | 沙箱用例需bubblewrap |
| [pi窗口设置与压缩上限测试](docs/compaction-limit.md#限制) | 窗口设置两个文件；上限测试七个文件 | 窗口设置只用模拟pi；上限套件含需本地pi的真实用例 |

详见[测试入口指南](docs/testing.md)。

## 本项目自管理

```mermaid
flowchart LR
  DB[("本仓库/.pm/project.sqlite<br/>计划的唯一真源")] -->|查询| CLI[干净技能目录的CLI]
  CLI -->|自进化| E["规划→实现→测试→门禁→验收→推送"] -->|回写| DB
```

| 项 | 规则 |
| --- | --- |
| 改进计划 | 子树`IMPR-ROOT`；不另建Markdown待办 |
| `.pm/` | 隐藏、Git忽略；不随克隆或技能包分发；`ls -la .pm`查看 |
| `PROGRESS.md` | 由计划库生成、可随交付提交的快照；不是备份或任务真源，每次交付提交前刷新 |
| `SKILL_HOME` | 已审查的干净技能目录，不用开发树里的候选代码 |
| 没有本库的克隆 | 按[上手指南](docs/getting-started.md)确认建档；不复制开发库，不重放旧批次 |
| 进度 | 状态数量 ≠ 工作量百分比 |
| 待答问题 | 先核对已有答复，不重复询问 |
| 用户提出问题或风险 | 先按原话保存`input.add`，再按需登记[台账](docs/ledger.md)；不编造来源、结论或依据 |
| [自进化](docs/evolution.md) | 仅本仓库 |

```sh
SKILL_HOME='/绝对路径/已审查的干净技能目录'
PROJECT='/绝对路径/本项目工作目录'
C="$SKILL_HOME/src/project-cli.js"
```

| 查询 | 命令 |
| --- | --- |
| 项目信息 | `node "$C" info --project "$PROJECT"` |
| 简报 | `node "$C" brief --project "$PROJECT"` |
| 下一个待答问题 | `node "$C" next --project "$PROJECT"` |
| 改进计划 | `node "$C" tree --project "$PROJECT" --root IMPR-ROOT` |
| 改进进度 | `node "$C" progress --project "$PROJECT" --root IMPR-ROOT` |
| 问题/风险台账 | `node "$C" records --project "$PROJECT"`；规则见[台账说明](docs/ledger.md) |
| 归档原文（返回JSON的`text`） | `node "$C" input --project "$PROJECT" --id <输入ID>` |

| 归档输入ID | 内容 |
| --- | --- |
| `O-REQ-SOURCE-6D2C54BAE13A` | 原需求全文 |
| `O-UNIFIED-TASK-MAP` | 33项历史需求、45个原话标题索引、25份任务文档目录（其中22份全文在该轮入库） |
| `O-MD-INTEGRATION-MAP` | 更早五份管理文档的归档 |

| 归档是 | 归档不是 |
| --- | --- |
| 登记时的快照，类型`observation`，含字节数与SHA256 | 实时计划、重新认证的用户原话、新的授权或预算 |
| 仅在本机数据库 | 技能包的一部分 |

| 管理文档 | 内容 |
| --- | --- |
| 已删除的重复文档 | 原需求、T006、T008、T010、T011 |
| 保留 | 其余契约、设计、来源与报告 |
| 更早状态 | [能力快照](https://github.com/12Tall/pm-skill/blob/6e35fbe8aadfd542a22e4d4497358e3dc1d42077/docs/capability-status.md) |
| 更早报告 | [T017报告](docs/reports/017-skill-entry.md) |

| 改进类型 | [交付规则](SKILL.md#改进交付) | 自动化现状 |
| --- | --- | --- |
| 已验收功能 | 推送main → nightly + 前后对比 | [每天自动运行](docs/nightly.md) |
| 纯文档 | 只出前后对比 | [离线预览](docs/improvement-preview.md)可用 |

## 数据、授权与交付

| 内容 | 上传 / 打包 |
| --- | --- |
| `src/` `hosts/` `test/` `docs/` `SKILL.md` | 是 |
| `.pm/`数据库、会话、凭据、日志 | **否** |
| `.pi/`开发宿主设置 | 不进技能包 |

| 项 | 规则 |
| --- | --- |
| Git忽略 | 先确认目标项目忽略`.pm/`；CLI不替你修改 |
| 配置、批准记录、SHA、审计 | 不是认证，不是沙箱 |
| 本仓库的模型授权 | 不转给技能用户；业务UX另行确认模型与范围 |
| 备份/搬迁 | 用[备份与恢复](docs/backup.md)；不直接复制活跃WAL库 |
| 结构升级 | 用[结构版本升级](docs/schema-upgrade.md)；展示影响并获用户明确同意，先关闭其它使用者 |
| 仓库 | <https://github.com/12Tall/pm-skill>；本地提交 ≠ 已推送 ≠ 已发布 |
