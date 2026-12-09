# 甘特网页

从计划数据库自动生成日期，导出为离线、只读的网页。不用手填日期。

```mermaid
flowchart LR
  H[("计划库")] -->|"状态变更时间"| A[实际日期] --> F["gantt.html"]
  H -->|"已确认点数 + 完成速度"| E[估算日期] --> F
```

```sh
node /绝对路径/pm-skill/src/html-cli.js gantt --project /绝对路径/我的项目 \
  [--time-zone Asia/Shanghai | --continuous]
```

需要考虑依赖、负责人和并行位置时，使用[排期命令](schedule.md)；本页仍按计划树顺序串行估算。

| 想要 | 选项 |
| --- | --- |
| 换位置 | `--out /路径/gantt.html`（默认`<项目>/.pm/gantt.html`） |
| 只看一个分支 | `--root 节点ID`；日期与全图相同 |
| 自己定速度 | `--points-per-day 10`（正数，至多3位小数；默认模式下表示每工作日点数） |
| 指定时区 | `--time-zone Asia/Shanghai`（IANA时区名；默认本机时区） |
| 使用旧日期规则 | `--continuous`（UTC连续时间；不能与`--time-zone`同用） |

## 日期怎么来的

| 状态 | 开始 | 结束 |
| --- | --- | --- |
| 已完成 | 实际；没登记过开始则未知（◆） | 实际 |
| 进行中 | 实际 | 估算 |
| 计划中 | 估算 | 估算 |
| 阻塞、已取消、无法估算 | 不排期，单独列出 | |

$$v_{all}=\frac{\text{已完成叶子的点数}}{\max(1,\ \text{建档至今的日历天数})}$$

$$v_{work}=v_{all}\times\frac{7}{5} \qquad \text{工期}=\frac{\text{点数}}{v_{work}}\times 8\text{小时}$$

| 估算的前提 | |
| --- | --- |
| 默认日历 | 全部任务使用所选时区周一至周五09:00–17:00；不扣午休，无节假日、自定义工时或个人日历 |
| 顺序 | 先进行中、后计划中，各按计划树顺序，一个接一个 |
| 没有考虑 | 依赖、并行、负责人 |
| 进行中的任务 | 按全部点数计剩余 |
| 实际日期 | 真实时刻不变，只按所选时区显示；登记时间可能晚于真正开始或结束 |
| 连续模式 | `--continuous`为UTC全天连续，保持原`点/天`和页面文字 |

没有依赖、`workers=1`、选项与生成时刻相同时，甘特待排叶子的估算结束、计划中叶子的估算开始与[排期命令](schedule.md)相同。

估算只在页面里，不写回计划库，也不是承诺。没有确认[工作量](workload.md)或还没有完成任何任务时，不给估算日期；可用`--points-per-day`指定速度，点数仍须已确认。

## 结果

| 输出字段 | 含义 |
| --- | --- |
| `tasks` `estimated` `unscheduled` | 所选范围的叶子数、有估算日期的、没有排期的 |
| `pointsPerDay` | 使用的速度；`0`：还没有完成的任务；`null`：已完成的任务都没有确认点数 |
| `calendar` `timeZone` | `workweek`与所选时区；连续模式为`continuous`与`UTC` |
| `out` `revision` `bytes` `gitIgnored` | 同[任务树网页](html-view.md) |

| 错误 | 处理 |
| --- | --- |
| `NOT_INITIALIZED` | 项目还没有建档 |
| `NOT_FOUND` | `--root`的节点不存在 |
| `OUTPUT_EXISTS` | 目标不是甘特页面，换一个`--out` |
| `BUSY` | 计划正在被修改，稍后重试 |
| `INVALID_ARGUMENT` | 选项或输出路径不对 |

分享前注意：页面含项目名、目标、任务标题、分类、状态、点数和日期。页面不联网，筛选只是隐藏，不是权限控制。

契约：[T-036](tasks/036-html-gantt.md)、[T-075](tasks/075-gantt-calendar.md)。测试：

```sh
node --test test/gantt-calendar.test.js test/gantt-view.test.js test/gantt-cli-acceptance.test.js
```
