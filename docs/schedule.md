# 本地工作周排期

只读估算计划叶子的开始、结束和等待对象；不写计划库、不派工，也不是交付承诺。

```mermaid
flowchart LR
  D[(计划库)] --> W[换成本地工作时间轴]
  W --> S[依赖、负责人、并行位置排期]
  S --> L[换回带偏移的本地时间]
```

## 用法

```sh
node src/schedule-cli.js plan --project ROOT \
  [--root ID] [--workers N] [--points-per-day X] \
  [--time-zone ZONE] [--continuous]
node src/schedule-cli.js plan --project ROOT --calendar-file FILE \
  [--root ID] [--workers N] [--points-per-day X]
node src/schedule-cli.js --help
```

API：

```js
import { planSchedule } from "./src/schedule.js";

const report = planSchedule(projectDir, {
  rootId: null,
  workers: 2,
  pointsPerDay: 3,
  generatedAt: "2026-12-12T00:00:00.000Z",
  calendar: "workweek",
  timeZone: "Asia/Tokyo",
});
```

| 选项 | 规则 |
| --- | --- |
| `--root ID` / `rootId` | 排期仍按整个项目计算，只筛选输出；不存在时报`NOT_FOUND` |
| `--workers N` / `workers` | 并行位置数，整数`1–64`；默认是待排叶子上不同负责人的数量，最少为1 |
| `--points-per-day X` / `pointsPerDay` | 每个并行位置每个工作日的点数；正数、最多3位小数、最大1000 |
| `--time-zone ZONE` / `timeZone` | IANA时区名；默认本机时区；无效时报`INVALID_ARGUMENT` |
| `--continuous` / `calendar: "continuous"` | 使用旧的UTC连续时间；不能同时指定时区 |
| `calendar: "workweek"` | 默认；使用下述本地工作周 |
| `generatedAt` | API必填的UTC `Z`时间；CLI使用当前时刻；`workweek`不得早于`1973-01-01T00:00:00.000Z`，`continuous`不受此限 |

## 旧日历模式

| 日历 | 时间 | 速度含义 | 输出 |
| --- | --- | --- | --- |
| `workweek`（默认） | 周一至周五，每天本地09:00–17:00 | 每位置每工作日点数 | 带本地偏移，如`+09:00`；零偏移写`+00:00` |
| `continuous` | UTC连续时间，一天24小时 | 与旧排期相同 | UTC `Z`格式 |

`workweek`不扣午休，不含节假日、自定义工时或个人日历；所有负责人使用相同的固定日历。`continuous`为UTC全天连续。

## 工作时间轴与公式

| 工作时间轴`w` | 规则 |
| --- | --- |
| 夜间和周末 | 长度为0 |
| 依赖 | 在`w`上计算 |
| 负责人占用 | 在`w`上计算 |
| 并行位置和排序 | 在`w`上计算 |

| 公式 | 条件 | 值 |
| --- | --- | --- |
| $v_{slot}$ | 给了`pointsPerDay` | 指定速度 |
| $v_{slot}$ | 自动速度 | $\dfrac{v_{all}}{\text{workers}}\times\dfrac{7}{5}$ |
| $\text{工期}_i$ | 所有任务 | $\max(1,\mathrm{round}(\dfrac{\text{点数}_i}{v_{slot}}\times8\text{小时}))\text{毫秒}$ |

| 速度项 | 规则 |
| --- | --- |
| `v_all` | 已完成叶子的有效点数 ÷ 项目建档到生成时刻的日历天数 |
| 乘`7/5`后 | 每周自动总产能与连续模式相同 |
| 进行中的任务 | 仍按全部点数估算 |

## 时间规则

| 情形 | 结果 |
| --- | --- |
| 工作日09:00前生成 | 当天09:00开始 |
| 工作日09:00–17:00生成 | 从该本地时刻开始 |
| 恰为17:00或之后生成 | 下一个工作日09:00开始 |
| 周末生成 | 下周一09:00开始 |
| `w`位于两个工作日边界，作为`start` | 后一个工作日09:00 |
| 同一边界作为`end`或`finishAt` | 前一个工作日17:00 |
| 夏令时 | 每个工作日仍算8小时墙上时间；不存在的本地时刻取跳变后的第一个时刻，重复时取较早一次 |
| 结果本地年份超过9999 | `INVALID_ARGUMENT` |

工作日换算按整周直接计算，不逐日遍历。

## 排期规则

| 项 | 规则 |
| --- | --- |
| 范围 | 待排叶子是`in_progress`或`planned`；`blocked`列入未排期；`done`与`cancelled`不输出 |
| 优先级 | 先`in_progress`，再`planned`；各自按计划树顺序 |
| 负责人 | 先取叶子自己的负责人，否则取最近的有负责人的祖先；同一负责人同一时刻至多一个任务 |
| 无负责人 | 只占一个并行位置，不增加负责人约束 |
| 依赖下游 | 下游是父节点时，对它的全部叶子生效；叶子也继承祖先上的依赖 |
| 依赖上游 | 上游`done`立即满足；否则等其全部待排叶子结束 |
| 已关闭叶子 | 上游的叶子都为`done`或`cancelled`时，即使父节点未关闭也立即满足 |
| 不能满足 | 上游自身`cancelled`，或其范围含`blocked`、缺点数、无速度、依赖环或其它未排期叶子 |
| 同一时刻 | 先释放已结束任务和负责人，再按优先级启动可开始任务 |

未排期原因依次为：`blocked`、`missing_points`、`no_velocity`、`cycle`、`waiting_unscheduled`。

## 例子

Asia/Tokyo、一个并行位置、`1点/工作日`：

| 生成与任务 | 开始 | 结束 |
| --- | --- | --- |
| 周五13:00生成；A为1点 | 周五13:00 | 下周一13:00 |
| 周六生成；A为1点 | 周一09:00 | 周一17:00 |
| B为2点且排在A后 | 周二09:00 | 周三17:00 |

## 输出

```text
projectId · revision · rootId · generatedAt · calendar · timeZone
workers · pointsPerDay · velocitySource · finishAt
tasks[]        id · title · state · owner · points · start · end · waitsFor[]
unscheduled[]  id · title · state · owner · points · reason · waitsFor[]
```

| 字段 | 规则 |
| --- | --- |
| `generatedAt` | 始终是UTC `Z`格式 |
| `calendar` / `timeZone` | 紧跟`generatedAt`；连续模式固定为`"continuous"` / `"UTC"` |
| `start`、`end`、`finishAt` | 工作周模式为含毫秒与偏移的本地ISO时间；连续模式为原有UTC `Z`时间 |
| `tasks` | 先按工作时间轴上的开始位置，再按排期优先级 |
| `unscheduled` | 计划树顺序 |
| `waitsFor` | 对该叶子生效且状态不是`done`的上游ID；去重后按码点排序 |

所选范围没有任务时返回空数组和`finishAt:null`。

## 自定义日历

| 自定义日历入口 | 规则 |
| --- | --- |
| CLI | `--calendar-file FILE`选择`pm.work-calendar` v1 |
| API | `{ calendar: "custom", workCalendar, generatedAt, rootId?, workers?, pointsPerDay? }` |
| 不能同用 | `--continuous`、`--time-zone`或API的`timeZone` |
| 文件 | 最大1 MiB的UTF-8 JSON |

```json
{
  "contract": "pm.work-calendar",
  "version": 1,
  "timeZone": "Asia/Shanghai",
  "week": {
    "mon": [["09:00", "12:00"], ["13:00", "18:00"]],
    "tue": [["09:00", "12:00"], ["13:00", "18:00"]],
    "wed": [["09:00", "12:00"], ["13:00", "18:00"]],
    "thu": [["09:00", "12:00"], ["13:00", "18:00"]],
    "fri": [["09:00", "12:00"], ["13:00", "18:00"]],
    "sat": [], "sun": []
  },
  "dates": { "2027-01-01": [] },
  "owners": { "小王": { "timeZone": "Europe/Berlin" } }
}
```

| 项 | 规则 |
| --- | --- |
| 区间 | 每日0–24个已排序、不重叠的`[开始,结束)`；开始为`00:00`–`23:59`，结束还可为`24:00`；跨午夜须拆分 |
| 日期例外 | `dates[YYYY-MM-DD]`替换周规则；个人日期 → 项目日期 → 个人周规则 → 项目周规则 |
| 负责人 | 沿用叶子或最近祖先的负责人；`owners`按标签精确匹配；无匹配使用项目日历 |
| 速度 | 不自动推算；给定`pointsPerDay`时，工作分钟=`points / pointsPerDay × 480`，毫秒按四舍五入且至少1；未给则为`no_velocity` |
| 事件 | UTC中处理依赖、同人占用与并行位置；非工作时段暂停并释放位置，已开始任务优先续做且不被抢占 |
| 无速度/时间 | 未给速度为`no_velocity`；从需要运行时起400个本地日无区间为`no_available_time` |
| 夏令时 | 每个边界必须唯一对应UTC；不存在或重复时报`INVALID_ARGUMENT`，可用日期例外修正 |
| 输出 | `pm.calendar-schedule` v1，含规范化日历SHA-256、每任务时区/工作分钟及本地偏移时间 |

| 纯逻辑模块`src/custom-calendar.js` | 规则 |
| --- | --- |
| `parseWorkCalendar(value)` | 导出函数 |
| `getUtcIntervals(calendar, owner, localDate)` | 按上述优先级返回该本地日期的UTC区间 |
| └─&nbsp;区间格式 | `[开始毫秒,结束毫秒]` |
| 规范化摘要 | 递归按Unicode码点排序键；无空白 |
| └─&nbsp;省略字段 | 顶层`dates`/`owners`视为`{}` |
| [甘特网页](gantt-view.md) | 可用同一个`--calendar-file`直接展示这份全项目排期结果 |
| └─&nbsp;估算 | 不会另行估算 |

## 限制

| 项 | 边界 |
| --- | --- |
| 数据 | 节点、工作量、依赖和负责人来自同一个只读事务 |
| 日历 | 默认模式固定周一至周五09:00–17:00；自定义排期支持节假日、自定义工时与个人日历；`--continuous`为UTC全天连续 |
| 规模 | 支持计划库现有节点规模与依赖上限；树、依赖环和工作周换算不用递归或逐日循环 |
| 确定性 | 不使用随机数、网络或模型；相同数据库、选项与`generatedAt`得到相同输出 |
| 甘特网页 | `gantt --calendar-file`采用同次自定义排期结果，包含依赖、负责人、并行位置与暂停续做；默认工作周模式仍为串行估算，`gantt --continuous`使用旧UTC连续规则 |
| 不包含 | 费用、关键路径承诺、自动派工、状态修改 |

## 测试

```sh
node --test --test-reporter=tap \
  test/schedule.test.js \
  test/schedule-acceptance.test.js \
  test/schedule-calendar.test.js
npm test
```
