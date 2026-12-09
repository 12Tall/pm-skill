# T-075：甘特网页使用本地时区与工作日历

来源：`U-GANTT-CALENDAR-OK`；计划项`E-GANTT-CALENDAR`。在[T-036](036-html-gantt.md)上修改，日历规则引用[T-073](073-schedule-calendar.md)第2、3节与其“复核后的补充”；未提到的规则不变。

```mermaid
flowchart LR
  H[(计划库)] --> S["gantt-schedule：原有串行顺序"]
  K["work-calendar.js（与排期共用）"] --> S --> V["gantt-view：本地日期"] --> F[gantt.html]
```

## 1. 命令

```sh
node src/html-cli.js gantt --project ROOT [--out FILE] [--root ID] [--points-per-day N] [--time-zone ZONE | --continuous]
```

| 选项 | 规则 |
| --- | --- |
| 默认 | `workweek`，本机时区 |
| `--time-zone ZONE` | 同T-073；无效→`INVALID_ARGUMENT` |
| `--continuous` | 日期与页面文字同T-036：UTC连续时间；与`--time-zone`同用→`INVALID_ARGUMENT` |
| 其它子命令（`export` `repo` `er`）给出这两个选项 | `INVALID_ARGUMENT` |
| 输出JSON | 在`pointsPerDay`之后新增`calendar`（`"workweek"`/`"continuous"`）与`timeZone`（`continuous`为`"UTC"`） |
| 失败 | 不创建、不改动输出文件 |

## 2. 内部接口

`buildSchedule`的输入可选增加`calendar`、`timeZone`；**省略`calendar`等于`"continuous"`**，其输出与现在完全相同，所以已有API测试不用改。`calendar:"workweek"`时`timeZone`省略为本机时区，结果另含`calendar`与`timeZone`，`selectScheduleRoot`保留它们，`renderGanttHtml`按它们显示。所有时间仍是UTC毫秒整数。

## 3. 日期（`workweek`）

| 项 | 规则 |
| --- | --- |
| 实际日期 | 真实时刻不变，包括夜间与周末；只按所选时区显示 |
| 估算 | 从生成时刻换到工作时间轴，按原串行顺序累加，边界的`start`/`end`显示规则同T-073 |
| 自动速度 | 日历天速度 × 7/5；`pointsPerDay`为每个工作日的点数。`--points-per-day`不换算 |
| 与排期一致 | 没有依赖、`workers=1`、其它选项相同且`generatedAt`相同时，各待排叶子的估算`end`、计划中叶子的`start`与`planSchedule`是同一时刻 |
| `--root` | 日期仍与全图相同 |

## 4. 页面（`workweek`）

| 项 | 规则 |
| --- | --- |
| 日期文字 | 按所选时区，不再写`UTC`；页面一处写明时区名；生成时间同样按该时区。不依赖打开页面的电脑的时区 |
| 时间轴 | 刻度落在所选时区的当地零点（或月、年的第一天），夏令时切换日也是；零点不存在时取当天第一个时刻 |
| 速度 | 写`点/工作日` |
| 说明 | 写明周一至周五、09:00–17:00、不含节假日与午休，仍是串行估算 |
| 转义与安全 | 同T-036：离线、不联网、不增加外部资源；时区名按文本转义 |

## 5. 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/gantt-schedule.js` `src/gantt-view.js` `src/html-cli.js` `test/gantt-calendar.test.js` `docs/gantt-view.md`；`docs/schedule.md`中关于甘特页面不同的说明；`README.md` `SKILL.md`只改有关之处 |
| 实现（共用日历） | `src/work-calendar.js`只可新增方法（例如返回毫秒），不改已有方法的行为 |
| 实现（已有测试） | `test/gantt-cli-acceptance.test.js` `test/gantt-schedule-acceptance.test.js` `test/gantt-view.test.js`：经CLI且需要旧行为的用例只加`--continuous`与两个新增输出字段，不改其它期望 |
| 独立测试 | `test/gantt-calendar-acceptance.test.js`：各表各行，用CLI与第2节接口；指定时区与`generatedAt`；含夏令时、周末、边界、与`planSchedule`一致 |

不写计划库，不加依赖包，不改`src/schedule.js`。
