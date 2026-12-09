# T-073：排期使用本地时区、工时与休息日

来源：`U-SCHEDULE-LOCAL-TZ`、`U-HOURS-YES-PI-A`；计划项`E-SCHEDULE-CALENDAR`。在[T-069](069-schedule.md)上修改；未提到的规则不变。

```mermaid
flowchart LR
  G[生成时刻] --> W["换成工作时间轴 w"] --> S["原有排期：依赖、负责人、并行位置"] --> L["换回本地日期与时刻"]
```

| 已确认（用户） | 主控设定的默认值 |
| --- | --- |
| 本地时区；周一至周五；每天8小时；所有人相同 | 当天09:00–17:00，不扣午休；不含节假日 |

## 1. 两种日历

| 日历 | 选择 | 行为 |
| --- | --- | --- |
| `workweek` | 默认 | 本契约 |
| `continuous` | CLI `--continuous`；API `calendar:"continuous"` | 与T-069完全相同：UTC连续时间、`Z`格式、速度不换算 |

| 选项 | 规则 |
| --- | --- |
| `--time-zone ZONE` / `timeZone` | IANA时区名；默认本机时区（`Intl.DateTimeFormat().resolvedOptions().timeZone`）；无效→`INVALID_ARGUMENT`；与`continuous`同用→`INVALID_ARGUMENT` |
| `calendar` | 只接受`"workweek"`或`"continuous"`，否则`INVALID_ARGUMENT` |

## 2. 工作时间轴

一个工作日 = 本地09:00至17:00 = 8小时的墙上时间。w是连续的工作毫秒数，夜间与周末长度为0；排期中的先后与并行全部在w上比较。

$$\text{工期}_i=\max\left(1,\ \mathrm{round}\left(\frac{\text{点数}_i}{v_{slot}}\times 8\text{小时}\right)\right)\text{毫秒}$$

| 项 | 规则 |
| --- | --- |
| 生成时刻不在工作时间 | 从下一个工作日（或当天）09:00开始；恰为17:00算下一个工作日09:00 |
| w落在两个工作日的边界 | 作为`start`显示为后一个工作日09:00；作为`end`、`finishAt`显示为前一个工作日17:00 |
| 夏令时 | 按墙上时间计算，每个工作日都算8小时；本地时刻不存在时取跳变后的第一个时刻，重复时取较早的一个 |
| 规模 | 按周直接计算，不逐日循环 |
| 结果年份超过9999 | `INVALID_ARGUMENT` |

## 3. 速度

`pointsPerDay`在`workweek`下表示每个并行位置每个**工作日**的点数。

$$v_{slot}=\begin{cases}\text{指定速度}, & \text{给了 --points-per-day}\\ \dfrac{v_{all}}{\text{workers}}\times\dfrac{7}{5}, & \text{否则}\end{cases}$$

$v_{all}$仍按日历天计算；乘7/5使每周总产能不变。

## 4. 输出

| 字段 | `workweek` | `continuous` |
| --- | --- | --- |
| `calendar`（新增） | `"workweek"` | `"continuous"` |
| `timeZone`（新增） | 时区名 | `"UTC"` |
| `start` `end` `finishAt` | 带偏移的本地ISO时间，含毫秒，如`2026-12-09T09:00:00.000+09:00`；偏移为0时写`+00:00` | 原`Z`格式 |
| `generatedAt` | 仍为UTC `Z`格式 | 不变 |

两个新增字段放在`generatedAt`之后。`tasks`先按w上的开始位置，再按优先级排序。

| 例：Asia/Tokyo，1个位置，1点/工作日 | 开始 | 结束 |
| --- | --- | --- |
| 生成于周五13:00；A为1点 | 周五13:00 | 下周一13:00 |
| 生成于周六；A为1点 | 周一09:00 | 周一17:00 |
| 同上，B为2点，排在A后 | 周二09:00 | 周三17:00 |

## 5. 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/schedule.js` `src/schedule-cli.js` 可新建`src/work-calendar.js` `test/schedule-calendar.test.js` `docs/schedule.md`；`README.md` `SKILL.md`只改有关之处 |
| 实现（已有测试） | `test/schedule.test.js` `test/schedule-acceptance.test.js`：需要旧行为的用例只加`--continuous`或`calendar:"continuous"`与两个新增输出字段，不改其它期望 |
| 独立测试 | `test/schedule-calendar-acceptance.test.js`：各表各行，只用公开CLI与API，指定`timeZone`和`generatedAt`；含夏令时时区、周末、边界与依赖并行 |

不改甘特网页（`src/gantt-*`、`src/html-cli.js`）：它仍按原方式估算，`docs/schedule.md`须写明两者日期可能不同。不写计划库，不加依赖包。

## 复核后的补充

| 项 | 决定 |
| --- | --- |
| `workweek`的最早生成时刻 | `generatedAt`早于`1973-01-01T00:00:00.000Z`→`INVALID_ARGUMENT`；此后各IANA时区的偏移都是整分钟，不再处理带秒的历史偏移。`continuous`不受影响 |
