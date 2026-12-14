# 角色卡：`report` 视图

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role report`

## 入口

| 可用 | 入口 |
| --- | --- |
| [计划树形表格](../docs/tree-table.md)（只读Markdown或终端文字） | `src/tree-table-cli.js plan` / `json` |
| [可提交的进度快照](../docs/progress-file.md)（计划库仍是唯一真源，不是备份）；加载时的实时进度摘要 | `src/progress-cli.js write` / `check` / `show` |
| [计划树网页](../docs/html-view.md)（只读） | `src/html-cli.js export` |
| [仓库文件网页](../docs/repo-view.md)（只读） | `src/html-cli.js repo` |
| [甘特网页](../docs/gantt-view.md)（只读；支持本地工作周与自定义工作日历，不是承诺） | `src/html-cli.js gantt` |
| [本地工作周或自定义工作日历、依赖、负责人和并行排期](../docs/schedule.md)（只读估算，不是承诺） | `src/schedule-cli.js plan` |
| [数据库ER网页](../docs/er-view.md)（只读；文件由用户指定） | `src/html-cli.js er` |
| [剩余天数预测](../docs/forecast.md)（只读；统计估算，不是承诺） | `src/forecast-cli.js forecast` |
| [本机监视](../docs/monitor.md)：MCP调用记录与用到本技能的对话（只读；仅本机，不上传） | `src/usage-cli.js summary` / `calls`；`src/monitor-cli.js conversations` / `serve` |
| [阶段度量](../docs/stage-metrics.md)：耗时、工具、令牌、重试、管理开销与会话方式 | `src/usage-cli.js stage-add` / `stages` |

## 细节文档

| 当前任务 | 先读 |
| --- | --- |
| 用Markdown或终端文字查看、展示计划 | [树形表格](../docs/tree-table.md)；贴到外面前检查私人信息与`@名字` |
| 用网页查看或展示计划 | [HTML任务视图](../docs/html-view.md)；给别人看时先问是否用`--no-details` |
| 用网页查看或展示仓库文件 | [HTML仓库视图](../docs/repo-view.md)；用户要求时才加`--worktree` |
| 查看本技能的MCP调用或对话记录 | [本机监视](../docs/monitor.md)；读会话前须用户同意；网页只绑127.0.0.1 |

## 限制

| 类别 | 限制 |
| --- | --- |
| 已实现：日历 | 节假日、自定义工时、个人日历 |
| ├─&nbsp;入口 | [排期](../docs/schedule.md#自定义日历)与[甘特网页](../docs/gantt-view.md)均支持`--calendar-file` |
| ├─&nbsp;甘特时区 | 统一按顶层时区显示 |
| └─&nbsp;默认模式 | 仍固定周一至周五09:00–17:00；所有人相同 |
