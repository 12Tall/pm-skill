# pm-skill

一个可加载到智能体工具中的**项目 / 计划管理技能**：用 JavaScript CLI 和每项目独立 SQLite 保存需求、来源、澄清、计划与验收证据，并按用户确认的叶子工作量计算进度。

**技能入口是 [SKILL.md](SKILL.md)，使用步骤见 [上手指南](docs/getting-started.md)。** `.pm/` 是项目数据或本地开发证据的位置，不是技能成品，也不需要把本仓库的 `.pm/` 复制给使用者。

## 现在能做什么

| 已交付能力 | 使用入口 | 边界 |
| --- | --- | --- |
| 首次运行配置的提案、确认、撤销和版本/宿主检查 | [运行配置](docs/runtime-onboarding.md) | 不验证模型可用性，不自动派工 |
| 每项目建档；保存原话、事实与逐项澄清 | [项目数据与 CLI](docs/project-database.md) | 显式选择目标项目，不共用全局业务库 |
| 分类计划树、状态/证据门禁、原子变更与简报 | [项目数据与 CLI](docs/project-database.md) | 父子关系不是依赖边；来源字段不等于身份认证 |
| 显式v1依赖图的只读拓扑与下游影响查询 | [`dependencies` / `impact`](docs/project-database.md#只读依赖与影响查询) | 每次传入图文件；不持久化、不推断父子边、不排期或预测 |
| 确认叶子1/2/3/5/8点后汇总进度 | [工作量与进度](docs/workload.md) | 验收完成才计完成量；缺权重/冲突不输出完整百分比 |
| 证据清单的纯数据声明预检 | [清单 API](docs/evidence-inventory.md) | 无新增CLI，不读真实文件、不认证或批准执行 |
| 离线改进前后对比预览 | [预览 CLI/API](docs/improvement-preview.md) | 显式已审阅JSON→Markdown/JSON；不核验Git/证据/截图，不打包或发布 |
| 无头子智能体；一条命令一次的自进化循环 | [使用说明](docs/headless.md) | 仅Linux上的pi，必须有bubblewrap；`--push`直接推送远端main |

除上述有界只读依赖查询外，既有能力对应已验收的T001–T004、T013、T022离线切片与T026；依赖查询的精确边界见项目数据协议。核心无外部运行时依赖，不依赖pi SDK；这不等于所有宿主都已完成实际适配。

## 加载与开始使用

先按[上手指南](docs/getting-started.md)从**已审查的提交**取得干净运行目录，保留`SKILL.md`、`package.json`、`src/`、`config/`、`docs/`等相对布局。不要直接复制混有未验收候选的开发工作区，也不要带上开发宿主的`.pi/`设置或本地数据库/日志。

pi的显式加载方式：

```sh
pi --skill /绝对路径/pm-skill/SKILL.md
```

其他支持技能的工具按各自规范加载运行目录；不支持自动发现时，让宿主读取`SKILL.md`并使用相同CLI。以上是加载方式，不是已完成产品调度或跨宿主验收的声明。

可以这样向加载后的智能体提出任务：

> 请管理 `/绝对路径/我的项目`。先核实项目名称、目标和现有记录，逐项澄清需求；任何模型调用和工作量建议先按技能规则确认。

技能随后应：

1. 核实**目标项目**和数据访问/建档范围，先读取现有信息，不覆盖已有数据库。
2. 展示当前宿主、调度及模型候选，记录最终用户对当前版本的真实确认；只有用户要求时才通过无头入口派子智能体。
3. 保存原话 → 逐项澄清 → 整理计划 → 原子应用 → 回读核对。
4. 用户确认叶子工作量后，由`progress`计算；验收通过后才记录完成。

所有命令中，脚本路径指向**技能安装目录**，`--project`指向**被管理项目**。不要把两者混为一处。完整命令及首次操作示例见[上手指南](docs/getting-started.md)。

## 运行要求与验证范围

- Node.js声明下限为22.13.0，无需`npm install`。历史上已验证Linux x64的精确版本22.13.0与26.13.1；其他版本/系统需另行核验。
- T004的107项是其已验收版本的历史回归，不是当前开发工作区的成绩。T013有单独的限定验收，历史数字不能相加当作本轮结果。
- 固定源提交`8b47fe6`已生成[本地技能包](docs/reports/018-skill-bundle.md)，并完成[核心使用流程验证](docs/reports/019-skill-journey.md)：两精确Node版本的独立测试与主控复跑各12/12，仍有明确的边界覆盖限制，不是宿主或整技能验收。
- [测试入口指南](docs/testing.md)：在**已审查提交的干净导出**中，`npm test`固定默认回归，`npm run test:entrypoints`验证入口，`npm run test:journey`仍需显式包路径与全新合成根。[T021验收](docs/reports/021-test-entrypoints.md)中，两精确Node共用现有npm11.20.0，默认有/无旅程变量各173/173、专项9/9、旅程12/12（含父项）。显式选择测试文件不隔离脏工作区的候选源码，不在开发树直接套用这些成绩。
- [T022离线预览验收](docs/reports/022-improvement-preview.md)：两个精确Node版本在独立与主控的新七文件副本中，各自测20/20、独立16/16、联合36/36；显式运行新测试，不改默认npm入口，也未重打固定`8b47fe6`包。用法：`node scripts/improvement-preview.js --input /绝对路径/已审阅预览.json --format markdown`（也支持`json`）；[示例](examples/improvement-preview.json)仅为合成数据。
- 兼容边界见[T004报告](docs/reports/004-node-compatibility.md)；清单声明边界见[T013报告](docs/reports/013-evidence-inventory.md)。

## 尚未作为可用功能交付

- **问题/风险专门台账**：T005已有候选，但独立验收仍受阻，不能调用它冒充正式能力。
- **HTML**：已有合成、离线、静态只读样稿的限定验收，但尚未随运行版本交付；正式界面、真实数据导出不是已实现能力。
- **宿主/UX/交接协议候选**：T009/HP001、T012/U045及本轮T016未通过相应门禁，不因文件存在或自测绿色而启用。
- **依赖持久化/编辑、负责人、工期、预测、多任务调度、安全暂停/恢复、上下文压缩策略和跨宿主验证**：尚未完成。当前只有对显式v1图文件的`dependencies`/`impact`只读查询；它不保存依赖、不推断计划父子边，也不提供排期或执行决策。当前压缩需求已确认为70%阈值、同一session自动/手动累计最多5次，普通对话不清零、新session归零，达到上限提醒并保存恢复现场；不是已实现能力。runtime v1仍只接受历史0.5声明，宿主设置未因此改变。

本仓库的适配优先级已确定为**pi → Claude Code**；这是开发顺序，不是两个宿主均已接通。优先补齐实际使用能力，不让新增内部治理功能挡住技能交付。更早的细分状态见[归档能力快照](https://github.com/12Tall/pm-skill/blob/6e35fbe8aadfd542a22e4d4497358e3dc1d42077/docs/capability-status.md)，仅按其历史时点理解；入口文档来源见[T017报告](docs/reports/017-skill-entry.md)。

## 本项目自管理

本仓库使用本技能的已验收项目CLI管理**现有的`<项目根目录>/.pm/project.sqlite`**；改进子树为`IMPR-ROOT`。当前计划、状态、澄清与进度从数据库读取，不再维护另一份Markdown待办表。`.pm/`是隐藏目录且被Git忽略：文件管理器需显示隐藏文件，终端可用`ls -la .pm`查看；数据库不会随克隆或技能包分发。

下面是对**本机已有、已授权项目**的查询示例。`SKILL_HOME`必须指向已审查的干净技能目录，不能直接调用开发树中的候选store；`PROJECT`指向本项目工作目录。其他克隆没有本库时，应按[上手指南](docs/getting-started.md)确认建档，不复制开发数据库或重放旧批次。

```sh
SKILL_HOME='/绝对路径/已审查的干净技能目录'
PROJECT='/绝对路径/本项目工作目录'
node "$SKILL_HOME/src/project-cli.js" info --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" brief --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" next --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" tree --project "$PROJECT" --root IMPR-ROOT
node "$SKILL_HOME/src/project-cli.js" progress --project "$PROJECT" --root IMPR-ROOT
node "$SKILL_HOME/src/project-cli.js" input --project "$PROJECT" --id O-MD-INTEGRATION-MAP
```

`O-MD-INTEGRATION-MAP`记录此前五份管理文档的归档；本轮统一映射为`O-UNIFIED-TASK-MAP`（33项历史需求、45个原话标题索引和25份含此前归档的任务文档目录）。本轮22份任务文档全文均已入库，原需求全文复用`O-REQ-SOURCE-6D2C54BAE13A`；用`input --id <输入ID>`查询完整原文，返回JSON的`text`字段即原文，UTF-8字节数/SHA256见映射。映射是登记时快照，不是另一份实时计划。归档均为`observation`，不把摘要引述重新认证为用户原话，也不将旧状态/命令/预算当成新授权。仅删除已核对的原需求及T006/T008/T010/T011五份重复管理文档；其余技术/API/测试契约、设计、需求来源与验收报告继续保留。归档仅在本机已有数据库中，不随克隆/技能包分发；无本库的使用者仍可按上手指南及保留的技术文档使用技能。

**自进化**：在上述变量基础上，`node "$SKILL_HOME/src/evolve-cli.js" cycle --project "$PROJECT" --root IMPR-ROOT --push`处理一个计划项并在通过检查后推送。步骤、状态与安全边界见[使用说明](docs/headless.md)。

本次文档去重不等于S2的全部历史核对完成，也不确认工作量、runtime或解除旧阻塞。状态数量不当作工作量百分比；历史待答记录须结合真实答复核对，不重复询问已经回答的问题。

[D3交付规则](SKILL.md)不变：改进前后对比list与适用截图；已验收功能改进推送main后发nightly，纯文档更新只出对比说明。T022仅交付离线声明预览；实际Git/证据/图片核验及Actions/runners打包上传仍未实现，不能声称已发布。

## 数据、授权与交付

- 每个目标项目使用自己的`.pm/project.sqlite`。先确认目标项目忽略`.pm/`；CLI不会替其他项目修改Git忽略规则。
- `.pm/`中的真实数据库、会话、凭据和本地执行日志不上传、不纳入技能包。`src/`、`test/`、公开`docs/`及`SKILL.md`才是代码、测试与使用文档交付。
- 配置、布尔批准、SHA或SQLite审计记录不是认证/沙箱；开发过程中的模型授权不能转给技能最终用户。业务UX使用也须确认具体模型和范围。
- 备份/搬迁先停止写入并采用适当SQLite流程；不要复制活跃WAL库后声称完整备份。
- 仓库地址：<https://github.com/12Tall/pm-skill>。本地提交不等于已推送或正式发布；本文不声称远端包含尚未推送的增量。
