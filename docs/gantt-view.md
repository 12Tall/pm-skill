# 甘特网页

从计划数据库自动生成日期，导出为离线、只读的网页。不用手填日期。

```mermaid
flowchart LR
  H[("计划库")] -->|"状态变更时间"| A[实际日期] --> F["gantt.html"]
  H -->|"已确认点数 + 完成速度"| E[估算日期] --> F
```

```sh
node /绝对路径/pm-skill/src/html-cli.js gantt --project /绝对路径/我的项目
```

需要考虑依赖、负责人和并行位置时，使用[排期命令](schedule.md)；本页现有串行输出不变。

| 想要 | 选项 |
| --- | --- |
| 换位置 | `--out /路径/gantt.html`（默认`<项目>/.pm/gantt.html`） |
| 只看一个分支 | `--root 节点ID`；日期与全图相同 |
| 自己定速度 | `--points-per-day 10`（正数，至多3位小数） |

## 日期怎么来的

| 状态 | 开始 | 结束 |
| --- | --- | --- |
| 已完成 | 实际；没登记过开始则未知（◆） | 实际 |
| 进行中 | 实际 | 估算 |
| 计划中 | 估算 | 估算 |
| 阻塞、已取消、无法估算 | 不排期，单独列出 | |

$$\text{速度} = \frac{\text{已完成叶子的点数}}{\max(1,\ \text{建档至今的天数})} \qquad \text{工期} = \frac{\text{点数}}{\text{速度}}$$

| 估算的前提 | |
| --- | --- |
| 顺序 | 先进行中、后计划中，各按计划树顺序，一个接一个 |
| 没有考虑 | 依赖、并行、休息日、负责人 |
| 进行中的任务 | 按全部点数计剩余 |
| 实际日期 | 是登记时间，可能晚于真正开始或结束 |
| 时区 | UTC |

估算只在页面里，不写回计划库，也不是承诺。没有确认[工作量](workload.md)或还没有完成任何任务时，不给估算日期；可用`--points-per-day`指定速度，点数仍须已确认。

## 结果

| 输出字段 | 含义 |
| --- | --- |
| `tasks` `estimated` `unscheduled` | 所选范围的叶子数、有估算日期的、没有排期的 |
| `pointsPerDay` | 使用的速度；`0`：还没有完成的任务；`null`：已完成的任务都没有确认点数 |
| `out` `revision` `bytes` `gitIgnored` | 同[任务树网页](html-view.md) |

| 错误 | 处理 |
| --- | --- |
| `NOT_INITIALIZED` | 项目还没有建档 |
| `NOT_FOUND` | `--root`的节点不存在 |
| `OUTPUT_EXISTS` | 目标不是甘特页面，换一个`--out` |
| `BUSY` | 计划正在被修改，稍后重试 |
| `INVALID_ARGUMENT` | 选项或输出路径不对 |

分享前注意：页面含项目名、目标、任务标题、分类、状态、点数和日期。页面不联网，筛选只是隐藏，不是权限控制。

契约：[T-036](tasks/036-html-gantt.md)。测试：

```sh
node --test test/gantt-view.test.js test/gantt-schedule-acceptance.test.js test/gantt-cli-acceptance.test.js
```
