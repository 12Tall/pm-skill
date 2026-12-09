# T-083：自定义工作日历与排期

来源：`U-GAPS-PHASE1-OK-20261209`、速度口径`U-CALENDAR-VELOCITY-OK-20261209`（答复`Q-GAPS-CALENDAR-VELOCITY`）、`U-CALENDAR-GO-20261209`；计划项`E-CAL-SCHEDULE`；设计[079 §2](../designs/079-capability-completion.md#2-建议a可配置工作日历)。甘特展示另见T-084，本任务不改甘特。

```text
日历文件 ─校验→ 每人本地区间 ─换成UTC→ 事件模拟（依赖·负责人·并行位置）→ 闭合报告 pm.calendar-schedule v1
```

## 1. 日历文件 `pm.work-calendar` v1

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
    "sat": [],
    "sun": []
  },
  "dates": { "2027-01-01": [], "2027-02-07": [["09:00", "18:00"]] },
  "owners": {
    "小王": { "timeZone": "Europe/Berlin", "dates": { "2027-01-05": [["09:00", "12:00"]] } }
  }
}
```

| 字段 | 规则 |
| --- | --- |
| 顶层键 | 恰为`contract` `version` `timeZone` `week` `dates` `owners`；`dates`、`owners`可省略（视为`{}`）；其它键拒绝 |
| `timeZone` | IANA时区名 |
| `week` | 恰为`mon`…`sun`七个键，全部必填 |
| 区间列表 | 数组，0–24个`[开始, 结束)`；`"HH:MM"`，`00:00`–`23:59`，结束还可为`"24:00"`（次日00:00）；开始 < 结束；按开始升序；不得重叠，首尾相接允许；`[]`表示休息 |
| `dates` | 键为有效日期`YYYY-MM-DD`（年份1973–9999）；值为区间列表，**替换**当天的周规则；同一对象内键不重复（JSON重复键按解析结果，不另检查）；每个对象最多5000个键 |
| `owners` | 键为负责人标签，与计划库负责人**精确**匹配，1–200字符；最多1000个；值的键只能是`timeZone` `week` `dates`，都可省略；`week`若给出须七键齐全 |
| 跨午夜 | 拆成两天的两个区间；单个区间开始晚于结束一律拒绝 |
| 文件 | CLI读取，UTF-8 JSON，最大1 MiB |

不合法一律`INVALID_ARGUMENT`，消息指出字段路径（如`owners.小王.dates.2027-01-05[0]`），不回显文件其它内容。

## 2. 某人某本地日期的可用区间

负责人：叶子自己的负责人，否则最近有负责人的祖先（与现有排期相同）；`owners`中没有该标签或无负责人时，用项目日历。

| 优先级 | 来源 |
| --- | --- |
| 1 | `owners[人].dates[日期]` |
| 2 | 顶层`dates[日期]` |
| 3 | `owners[人].week[星期]` |
| 4 | 顶层`week[星期]` |

| 项 | 规则 |
| --- | --- |
| 时区 | `owners[人].timeZone`，否则顶层`timeZone`；日期与时刻都按此时区的本地时间 |
| 换成UTC | 每个边界本地时刻须**恰好对应一个**UTC时刻；不存在或重复（夏令时）时整次排期失败：`INVALID_ARGUMENT`，消息含人（或`project`）、日期与边界；用户可用`dates`覆盖当天修正 |
| 只在需要时展开 | 只展开模拟实际查询到的日期，不预先展开全部年份 |

## 3. 速度与工期

$$\text{工作分钟}_i=\frac{\text{点数}_i}{\text{pointsPerDay}}\times 480 \qquad \text{工期毫秒}_i=\max\left(1,\ \mathrm{round}(\text{工作分钟}_i\times 60000)\right)$$

| 项 | 规则 |
| --- | --- |
| `pointsPerDay` | 每个并行位置每个**标准工作日（480分钟可用时间）**的点数；规则同现有`--points-per-day`（正数、≤3位小数、≤1000） |
| 未给 | 不自动推算，不套用`7/5`；全部待排叶子`unscheduled`，原因`no_velocity`；`velocitySource: null` |
| 给了 | `velocitySource: "explicit"` |
| 消耗 | 工期只在负责人的可用区间内消耗：4小时的日子只消耗240分钟 |

## 4. 排期（UTC事件模拟）

沿用现有：待排范围、优先级（先`in_progress`再`planned`，各按树序）、依赖继承与满足规则、`workers`默认与范围、`blocked`/`missing_points`/`cycle`/`waiting_unscheduled`。

| 规则 | 内容 |
| --- | --- |
| 可开始 | 时刻 ≥ `generatedAt`，且全部生效上游已结束 |
| 负责人 | 同一负责人同一时刻至多一个任务；开始了的任务做完前，该人不开始别的任务。无负责人任务不受此约束 |
| 运行 | 任务只在其日历（负责人或项目）可用区间内运行并占一个并行位置；区间外暂停并**释放**位置，下一可用区间续做 |
| 同一时刻的顺序 | ① 结束到点的任务与负责人；② 正在运行且仍可用的任务继续；③ 空位按优先级先给已开始而暂停的任务；④ 再按优先级给可开始的新任务 |
| 不抢占 | 正在运行的任务不会被让出位置 |
| 无可用时间 | 任务需要运行时，其日历从该时刻起连续400个本地日内没有任何可用区间：该叶子`unscheduled`，原因`no_available_time`；依赖它的叶子为`waiting_unscheduled`。已开始的任务也适用：移出`tasks`，列入`unscheduled` |
| 年份 | 任何输出本地年份 > 9999：`INVALID_ARGUMENT` |
| 确定性 | 不用随机数；相同数据库、日历、选项与`generatedAt`得到相同输出 |

未排期原因顺序：`blocked`、`missing_points`、`no_velocity`、`cycle`、`no_available_time`、`waiting_unscheduled`。

### 例子（项目日历即上文JSON，Asia/Shanghai，`workers=1`，`pointsPerDay=1`，无负责人）

| 情形 | 开始 | 结束 |
| --- | --- | --- |
| 2027-01-04（周一）08:00生成；A=1点 | 01-04 09:00 | 01-04 18:00 |
| B=2点，依赖A | 01-05 09:00 | 01-06 18:00 |
| 同上，但`dates`有`"2027-01-05": []` | 01-06 09:00 | 01-07 18:00 |
| 01-04 11:00生成；A=0.5点（240分钟） | 01-04 11:00 | 01-04 16:00（午休不计） |

## 5. 接口

| 入口 | 规则 |
| --- | --- |
| CLI | `node src/schedule-cli.js plan --project ROOT --calendar-file FILE [--root ID] [--workers N] [--points-per-day X]`；与`--continuous`、`--time-zone`同用为`INVALID_ARGUMENT`；文件不存在或读不了为`INVALID_ARGUMENT`；`--help`列出新用法 |
| API | `planSchedule(projectDir, { calendar: "custom", workCalendar: 对象, generatedAt, rootId?, workers?, pointsPerDay? })`；`calendar: "custom"`时必须有`workCalendar`、不得有`timeZone`；其它`calendar`值不得带`workCalendar` |
| 旧模式 | `workweek`、`continuous`的输入、输出与错误逐字节不变 |
| 新模块 | 日历校验与本地↔UTC换算放在新文件`src/custom-calendar.js`（纯逻辑，导出`parseWorkCalendar(value)`与按人、日期取UTC区间的函数，名称自定并写入`docs/schedule.md`） |

## 6. 输出 `pm.calendar-schedule` v1（闭合）

```text
contract · version · projectId · revision · rootId · generatedAt · calendar("custom")
calendarDigest · timeZone · workers · pointsPerDay · velocitySource · finishAt
tasks[]        id · title · state · owner · points · timeZone · workMinutes · start · end · waitsFor[]
unscheduled[]  id · title · state · owner · points · reason · waitsFor[]
```

| 字段 | 规则 |
| --- | --- |
| `contract` / `version` | `"pm.calendar-schedule"` / `1` |
| `calendarDigest` | 日历规范化JSON（键按码点排序、无空白，省略的`dates`/`owners`按`{}`）的SHA-256小写十六进制 |
| `timeZone` | 顶层日历时区；`finishAt`用此时区 |
| `tasks[].timeZone` | 该任务所用日历的时区；`start`/`end`用此时区 |
| 时间格式 | 含毫秒与偏移的本地ISO（零偏移`+00:00`）；`generatedAt`为UTC `Z` |
| `workMinutes` | 第3节的工作分钟，保留原精度（不取整） |
| `pointsPerDay` | 给定值或`null` |
| 排序 | `tasks`按UTC开始，再按优先级；`unscheduled`按树序；`waitsFor`同现有 |
| 空 | 所选范围无任务：空数组，`finishAt: null` |

## 7. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/schedule.md` | 新增“自定义日历”一节：文件格式、优先级、公式、事件规则、输出、限制（夏令时边界报错、400日无可用时间、甘特尚未使用）；旧内容不变 |
| `README.md` | “还不能做什么”中节假日/自定义工时/个人日历一行：排期已支持（链接`docs/schedule.md`），甘特仍为固定工作周（待T-084）；“现在能做什么”排期一行同步 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/custom-calendar.js`（新） `src/schedule.js` `src/schedule-cli.js` `test/calendar-schedule.test.js` 上节文档；已有`test/schedule*.test.js`中与本合同直接冲突的期望值只改冲突处（预期没有） |
| 独立测试 | `test/calendar-schedule-acceptance.test.js`：只用公开CLI与`planSchedule`，合成临时项目；覆盖各表各行与第4节例子，另含：午休、节假日、周末调班、半天假、个人时区（两人不同时区并行）、依赖跨日、并行位置争用与暂停续做、已开始任务优先续做、夏令时边界拒绝（如America/New_York 2027-03-14 02:30）、空日历→`no_available_time`、未给速度→`no_velocity`、规范化摘要稳定、旧`workweek`/`continuous`输出回归 |

验收命令（精确Node 22.13.0与26.13.1）：`node --test test/calendar-schedule*.test.js test/schedule*.test.js`与`npm test`。不调用任何模型，不写计划库，只用合成临时目录。
