# 角色卡：`pm` 计划

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role pm`

能力卡是公开接口真源；本卡只做路由。完整流程、字段、状态与边界见[计划完整细则](../docs/pm-role-details.md)。

## 每轮需求与计划管理

| 情形 | 先做 | 入口 / 细则 |
| --- | --- | --- |
| 每次加载 | 优先用`session.boot`聚合M1–M6；不可用时逐项回退 | `session-boot-cli.js boot`；[启动与录入](../docs/pm-role-details.md#入口) |
| 新请求 | 只读`info/brief/next`后，优先`input.capture`原子执行`input.add`+`label.set`；不可用时回退`plan.apply` | [每轮需求与计划管理](../docs/pm-role-details.md#每轮需求与计划管理) |
| M5启用 | `session.boot`只返回已确认配置；仍执行`git.issue-intake` | [Issue收件](../docs/git/issue-intake.md) |
| 恢复现场 | 读`brief`、`next`；按需局部读`tree/input/history` | `plan.brief`、`plan.next`、`plan.tree` |
| 找工具 | `input.add`后按M10查MCP/技能/函数/宿主能力；没有再问用户是否安装；最后才写脚本 | `pm_roles`→`pm_caps`→`pm_cap` |
| 调查澄清 | 调查现有代码、测试与构建，分事实/推测/待决定，只问仓库不能回答的项 | [调查后澄清](../docs/clarify.md) |
| 计划变更 | 先建议计划档位；按刚读到的revision原子应用并回读 | `plan.tier-suggest`、`plan.apply` |
| 风险写入 | 先`backup.create`；恢复须同意 | [备份恢复](../docs/backup.md) |
| 问题/风险 | 先存用户原话，再登记；关闭须有真实结论与依据 | [台账](../docs/ledger.md) |
| 约束 | 建议先存`proposed`；确认必须引用用户输入 | [产品约束](../docs/constraints.md) |
| 工作量/进度 | 不自动填点数；仅`status=ready`报告百分比 | [工作量](../docs/workload.md) |
| 执行中插入 | 默认不打断；同一写入位置或明确停止时只暂停受影响部分 | [插入任务](../docs/pm-role-details.md#执行中插入新任务) |
| 自动续接 | 完全完成且满足提交/推送条件后查询`next-task`；仅已确认开启时启动1项 | [执行中插入新任务](../docs/pm-role-details.md#执行中插入新任务) |

## 写入门禁

| 写入 | 要求 |
| --- | --- |
| 原话 | 保留全文、稳定ID和真实source；代理标签不是用户决定 |
| 事实 | `confirmed`引用户输入；`observed`引观察；建议用`proposed` |
| 澄清 | 先存回答，再`question.answer`；无答案不默认确认 |
| 节点 | `in_progress`须验收条件且无待答问题；`done`另须核验证据和后代闭合 |
| 批次 | 禁止手写SQL；参数和全部op见[计划完整细则](../docs/pm-role-details.md#每轮需求与计划管理) |
| 核对 | 回读局部结果；失败不得声称已保存或完成 |

## 常用细则

| 主题 | 文档 |
| --- | --- |
| 数据协议、负责人、依赖、续接、文档 | [项目数据协议](../docs/project-database.md) |
| 来源追踪、收件、标签、CLI复用 | [追踪](../docs/trace.md) · [收件](../docs/intake.md) · [标签](../docs/labels.md) · [CLI复用](../docs/cli-reuse.md) |
| 完整原角色卡内容 | [计划完整细则](../docs/pm-role-details.md) |
