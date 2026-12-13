# 开发本仓库

[返回README](../README.md)

## 验证历史与测试

### 跨宿主限定流程（2026-12-08）

| 项 | 结果 |
| --- | --- |
| 共同条件 | Linux x64；Node.js 26.13.1；技能提交 `4ef372f`；合成项目；沙箱；打印模式 |
| 共同通过范围 | 显式加载技能、创建项目、确认运行配置、保存 1 条请求、1 个问题和 2 个任务，并在新上下文只读恢复 |
| pi | 1.8.0；`/skill:pm-skill`；`gpt-5.6-sol`；首轮未通过（请求自相矛盾，且一条验收过严）；启动前修正这两处后第二轮通过 |
| Claude Code | 2.1.337；`/pm-skill`；`claude-sonnet-5-5`；首轮通过 |
| 本轮未验证 | 交互式 UI、自动技能发现、派工、Claude Code 压缩、Codex 与其它宿主、Windows、macOS；此后的核验见[自动发现与派工](runtime-onboarding.md#自动发现与派工2026-12-09) |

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
| [无头与自进化测试](evolution.md#测试) | 六个文件 | 沙箱用例需bubblewrap |
| [pi窗口设置与压缩上限测试](compaction-limit.md#限制) | 窗口设置两个文件；上限测试七个文件 | 窗口设置只用模拟pi；上限套件含需本地pi的真实用例 |

详见[测试入口指南](testing.md)。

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
| `progress/plan.html` `progress/gantt.html` | 同`PROGRESS.md`运行`progress-cli.js write --html-dir progress`生成；计划页无详情；nightly/正式版均上传两页为资产 |
| `SKILL_HOME` | 已审查的干净技能目录，不用开发树里的候选代码 |
| 没有本库的克隆 | 按[上手指南](getting-started.md)确认建档；不复制开发库，不重放旧批次 |
| 进度 | 状态数量 ≠ 工作量百分比 |
| 待答问题 | 先核对已有答复，不重复询问 |
| 用户提出问题或风险 | 先按原话保存`input.add`，再按需登记[台账](ledger.md)；不编造来源、结论或依据 |
| [自进化](evolution.md) | 仅本仓库 |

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
| 问题/风险台账 | `node "$C" records --project "$PROJECT"`；规则见[台账说明](ledger.md) |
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

| 改进类型 | [交付规则](../roles/review.md#改进交付) | 自动化现状 |
| --- | --- | --- |
| 已验收功能 | 推送main → nightly + 前后对比 | [每天自动运行](nightly.md) |
| 纯文档 | 只出前后对比 | [离线预览](improvement-preview.md)可用 |

## 本仓库交付

| 内容 | 上传 / 打包 |
| --- | --- |
| `src/` `hosts/` `test/` `docs/` `SKILL.md` | 是 |
| `.pi/`开发宿主设置 | 不进技能包 |

| 项 | 规则 |
| --- | --- |
| 本仓库的模型授权 | 不转给技能用户；业务UX另行确认模型与范围 |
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
