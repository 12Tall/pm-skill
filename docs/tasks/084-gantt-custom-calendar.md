# T-084：甘特网页使用自定义日历排期

来源：`U-GAPS-PHASE1-OK-20261209`、`U-CALENDAR-VELOCITY-OK-20261209`、`U-CALENDAR-GO-20261209`；计划项`E-CAL-GANTT`；依赖已交付的[T-083](083-calendar-schedule.md)（`planSchedule`的`calendar: "custom"`与`pm.calendar-schedule` v1）。

```text
日历文件 → planSchedule(custom, 全项目, generatedAt) → pm.calendar-schedule
                                                        │（同一份结果，不另估）
计划库快照 + 历史 ──────────────→ buildSchedule(custom) → pm.gantt-schedule → gantt.html
```

## 1. `buildSchedule`（`src/gantt-schedule.js`）

| 输入 | 规则 |
| --- | --- |
| `calendar: "custom"` | 新模式；必须同时给`calendarSchedule`；不得给`timeZone`、`pointsPerDay` |
| `calendarSchedule` | `planSchedule`返回的`pm.calendar-schedule` v1报告，`rootId`须为`null`；其`projectId`、`revision`、`generatedAt`须与快照和`generatedAt`相同，否则`INVALID_ARGUMENT` |
| 其它`calendar`值 | 不得带`calendarSchedule`；`workweek`、`continuous`与省略时的输入、输出、错误逐字节不变 |

| 叶子 | 开始 | 结束 |
| --- | --- | --- |
| `done` / `cancelled` / `blocked` | 与现在相同 | 与现在相同 |
| `planned`且在报告`tasks`中 | 报告`start`（估算） | 报告`end`（估算） |
| `in_progress`且在报告`tasks`中 | 实际开始（与现在相同） | 报告`end`（估算） |
| 在报告`unscheduled`中（`blocked`以外） | 不排期，`unscheduledReason`取报告`reason` | |

| 输出字段 | custom模式 |
| --- | --- |
| `calendar` / `timeZone` | `"custom"` / 报告`timeZone` |
| `calendarDigest` | 报告`calendarDigest`；**只在custom模式出现**，紧跟`timeZone` |
| `velocity` | `pointsPerDay` = 报告`pointsPerDay`；`source` = 报告`velocitySource`（`"explicit"`或`null`）；`completedPoints`、`elapsedDays`按现有规则 |
| `forecast.finishAt` | 所选范围估算结束的最大值；与报告一致时即报告`finishAt`的时刻 |
| 时间 | 仍为UTC毫秒整数 |

一致性：对所选范围每个叶子，估算开始/结束的时刻 = `Date.parse(报告start/end)`；未排期原因相同。

## 2. 网页（`src/gantt-view.js`）

| 项 | custom模式 |
| --- | --- |
| 时间轴与日期显示 | 用报告顶层`timeZone`（各人时区只影响排期，不分别显示） |
| 说明文字 | “自定义日历”、时区、`calendarDigest`前12位、速度`X 点/标准工作日`（无速度时写未指定） |
| 未排期原因文字 | `no_velocity`：`未指定--points-per-day，无法估算`；`no_available_time`：`日历内400日没有可用时间`；其它原因沿用现有文字 |
| 不得包含 | 日历文件内容、负责人的时区与例外日期（只显示摘要与顶层时区） |
| 其它 | 离线、只读、筛选与文字安全规则不变 |

## 3. CLI（`src/html-cli.js`）

| 项 | 规则 |
| --- | --- |
| 用法 | `gantt --project ROOT --calendar-file FILE [--out FILE] [--root ID] [--points-per-day X]`；`--help`同步 |
| 互斥 | 与`--time-zone`、`--continuous`同用：`INVALID_ARGUMENT` |
| 文件 | 读取与校验规则与`schedule-cli --calendar-file`相同（可复用T-083的函数） |
| 生成 | 用同一个`generatedAt`调用`planSchedule`（custom，`rootId: null`）和`buildSchedule`；两次读取的计划库`revision`不同：`BUSY` |
| 结果JSON | 在现有字段上：`calendar: "custom"`、`timeZone`、`calendarDigest`；`pointsPerDay`为给定值或`null` |

## 4. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/gantt-view.md` | 新增`--calendar-file`：日期来自排期命令同一结果（含依赖、负责人、并行位置）、说明文字、限制 |
| `docs/schedule.md` | 删去“甘特尚未使用自定义日历”的限制，改为链接甘特 |
| `README.md` | 节假日/自定义工时/个人日历一行：甘特也已支持；“现在能做什么”甘特一行同步 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/gantt-schedule.js` `src/gantt-view.js` `src/html-cli.js` `test/gantt-custom.test.js` 上节文档；已有`test/gantt*.test.js` `test/html-cli*.test.js`中只因`--help`新用法而冲突的期望值只改冲突处 |
| 独立测试 | `test/gantt-custom-acceptance.test.js`：合成临时项目与日历文件；经`buildSchedule`、`planSchedule`与`html-cli gantt`检查第1–3节各表各行：与`schedule-cli plan --calendar-file`同一`generatedAt`时各叶子时刻相等（含依赖、两人不同时区并行、暂停续做、进行中叶子的实际开始）、`no_velocity`与`no_available_time`文字、`--root`只筛选、互斥与报告不匹配被拒、页面不含负责人时区与例外日期、旧模式输出回归 |

验收命令（精确Node 22.13.0与26.13.1）：`node --test test/gantt*.test.js test/html-cli*.test.js test/calendar-schedule*.test.js`与`npm test`。不调用任何模型，不写计划库，只用合成临时目录。
