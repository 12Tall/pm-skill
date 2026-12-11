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
| 全部能力与边界 | [能力与边界](docs/capabilities.md) |
| 开发本仓库 | [本项目自管理](#本项目自管理)、[AGENTS.md](AGENTS.md) |

## 现在能做什么

| 能力 | 入口 | 边界 |
| --- | --- | --- |
| 建档；保存原话、事实、澄清 | [项目数据与CLI](docs/project-database.md) | 必须指定目标项目；无全局库 |
| 计划树、状态/证据门禁、原子变更、简报 | [项目数据与CLI](docs/project-database.md) | 父子 ≠ 依赖；来源字段 ≠ 身份认证 |
| 叶子1/2/3/5/8点，汇总进度 | [工作量与进度](docs/workload.md) | 验收后才计完成；缺权重不给百分比 |
| 问题/风险台账：登记、关联任务、查询、显式关闭 | [问题/风险台账](docs/ledger.md) | 来源须真实；台账不计点，关闭不自动改变任务 |
| 证据核验：任务绑定到提交里的文件，以后查出变化 | [证据核验](docs/evidence-binding.md) | 真实读取Git；只说明有没有变，不说明测试通过或任务完成 |
| 计划数据库的备份、检查、恢复 | [备份与恢复](docs/backup.md) | 手动运行；不加密、不上传；恢复不删除旧库 |
| 无头子智能体 | [使用说明](docs/headless.md) | 任意命令、时限、并发、多任务、循环 |
| 零依赖stdio MCP：查询项目、受限写入、读取已确认运行配置 | [MCP服务](docs/mcp.md) | 不提供建档、运行配置确认、恢复或结构升级 |

完整列表见[全部能力与边界](docs/capabilities.md#现在能做什么)。

## 还不能做什么

| 类别 | 能力 / 范围 | 现状 |
| --- | --- | --- |
| 有限 | 按语义理解任务 | 提案由宿主智能体给出，须用户确认，不保证判断正确；[关键词建议](docs/node-dispatch.md#关键词建议只读)仍不理解否定 |
| 未实现 | 非Linux的运行中暂停；合作式暂停（C3） | 非Linux仅支持`jobs`/`queue`未启动保持 |
| 已知限制 | 暂停与cgroup边界 | [暂停限制](docs/headless.md#暂停限制) |
| 未实现 | pi、Antigravity CLI、Claude Code以外宿主的压缩上限 | 使用者可按[扩展说明](docs/compaction-limit.md#扩展到其它宿主)自行适配 |
| 未测 | Antigravity CLI 1.5.26–1.5.28 | [自动发现、派工、队列暂停](docs/runtime-onboarding.md#自动发现与派工2026-12-09)因429未测 |
| 未测 | 其它宿主 | Codex及pi、Claude Code、Antigravity CLI以外宿主见[未测范围](docs/runtime-onboarding.md#未测范围) |

完整列表见[全部能力与边界](docs/capabilities.md#还不能做什么)。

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

## 运行要求与验证范围

| 项 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0，无需`npm install`，不依赖pi SDK |
| 已验证 | Linux x64，精确版本22.13.0与26.13.1 |
| Windows CI | 核心范围（计划库CLI、MCP、备份恢复、文档、进度）在22.13.0、26.13.1通过；无头暂停、沙箱、cgroup仅Linux，见[CI矩阵](docs/ci-matrix.md) |
| macOS CI | `full`档在22.13.0、26.13.1无新失败（run 48816383421）；Linux专有功能按平台跳过，见[CI矩阵](docs/ci-matrix.md) |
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
| T004兼容性 | 107项 | [004][h-004-node-compatibility] |
| T013证据清单 | 限定验收 | [013][h-013-evidence-inventory] |
| 固定包`8b47fe6`及核心流程 | 两版Node各12/12，有覆盖限制，非整技能验收 | [018][h-018-skill-bundle]、[019][h-019-skill-journey] |
| T021测试入口 | 两版Node：默认173/173、专项9/9、旅程12/12 | [021][h-021-test-entrypoints] |
| T022离线预览 | 两版Node：自测20/20、独立16/16、联合36/36 | [022][h-022-improvement-preview] |
| T026/T027无头与自进化 | 两版Node：99/99 | [契约026][h-026-headless-evolution]、[027][h-027-general-headless] |
| T029压缩上限 | Node 26.13.1：51/51；22.13.0：48/51，其余3项需启动pi 1.8.0，它在22.13.0上无法启动 | [契约029][h-029-compaction-limit] |
| T030网页（提交`ac90ec0`） | 两版Node：36/36 | [契约030][h-030-html-task-view] |
| T031网页（提交`ac90ec0`） | 两版Node：37/37 | [契约031][h-031-html-repo-view] |
| T032备份恢复（提交`ac90ec0`） | 两版Node：49/49 | [契约032][h-032-backup-restore] |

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
| 更早报告 | [T017报告][h-017-skill-entry] |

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

[h-004-node-compatibility]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/004-node-compatibility.md

[h-013-evidence-inventory]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/013-evidence-inventory.md

[h-018-skill-bundle]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/018-skill-bundle.md

[h-019-skill-journey]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/019-skill-journey.md

[h-021-test-entrypoints]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/021-test-entrypoints.md

[h-022-improvement-preview]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/022-improvement-preview.md

[h-026-headless-evolution]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/026-headless-evolution.md

[h-027-general-headless]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/027-general-headless.md

[h-029-compaction-limit]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/029-compaction-limit.md

[h-030-html-task-view]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/030-html-task-view.md

[h-031-html-repo-view]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/031-html-repo-view.md

[h-032-backup-restore]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/032-backup-restore.md

[h-017-skill-entry]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/017-skill-entry.md
