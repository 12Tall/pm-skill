# T-036：自动生成日期的甘特HTML视图

| 来源 | 内容 |
| --- | --- |
| `U-HTML-CHARTS-REQUEST` | 甘特图做成HTML，便于筛选、理解和展示 |
| `U-GANTT-NIGHTLY-WEIGHTS` | “auto gen date”：日期自动生成，用户不手填 |
| `U-WEIGHTS-04-ANSWER` | 全部叶子工作量已确认，可用于估算 |

```mermaid
flowchart LR
  H[("计划库历史")] -->|"状态变更时间"| A["实际日期"] --> G["schedule（纯函数）"]
  W["已确认点数"] --> V["速度 = 完成点数 / 天数"] --> G
  G --> R["renderGanttHtml（纯函数）"] --> F["单个离线HTML"]
```

估算只在页面里，不写回计划库，不是承诺。不做依赖、资源、工作日历、关键路径、编辑。

## 命令

`node src/html-cli.js gantt --project ROOT [--out FILE] [--root ID] [--points-per-day N]`

| 项 | 规则 |
| --- | --- |
| `--out` | 默认`<ROOT>/.pm/gantt.html`；写入规则同`export`；标记`<!-- pm-skill:gantt-html v1 -->`；四种页面不能互相覆盖 |
| `--root` | 只显示该子树；速度与排程仍按整个项目计算，所以日期与全图相同 |
| `--points-per-day` | 正数，至多3位小数，≤1000；覆盖自动速度 |
| 成功 | `{"out","revision","tasks","estimated","unscheduled","pointsPerDay","bytes","gitIgnored"}`；`pointsPerDay`无法得出时为null |
| 读取 | 快照、历史、工作量来自同一revision；期间变化则重读，最多3次，之后`BUSY` |
| 其它命令 | 参数、输出、页面字节不变 |

## 日期规则：`src/gantt-schedule.js` 导出 `buildSchedule({snapshot, history, workloads, generatedAt, pointsPerDay})`

| 叶子状态 | 开始 | 结束 |
| --- | --- | --- |
| `done` | 最后一次完成之前、最近一轮的首个`in_progress`时间；没有→未知 | 最后一次变为`done`的时间（实际） |
| `in_progress` | 最近一轮的首个`in_progress`时间（实际） | 估算 |
| `planned` | 估算 | 估算 |
| `blocked` `cancelled` | 不排期，单独列出 | — |

一轮：从变为`in_progress`开始，到`done`、`planned`或`cancelled`为止；中间的`blocked`不结束这一轮。历史时间是登记时间，页面写明“登记时间，可能晚于实际工作”。

$$v = \frac{\sum \text{done叶子的有效点数}}{\max(1,\ \text{建档到生成时刻的天数})} \qquad \text{工期}_i = \frac{p_i}{v}$$

| 排程 | 规则 |
| --- | --- |
| 顺序 | 先`in_progress`，后`planned`；各按计划树的先序 |
| 方式 | 从生成时刻起一个接一个，不并行；`in_progress`按全部点数计剩余 |
| 无法估算 | 没有有效点数，或速度为0且未指定→“无法估算”，不给日期；不按0或1补 |
| 父节点 | 有日期的叶子后代的最早开始与最晚结束；只要含估算就标估算；有未排期后代时注明数量 |
| 时间 | 内部用UTC毫秒，确定；页面显示UTC日期 |

## 页面：`src/gantt-view.js` 导出 `renderGanttHtml(schedule, {generatedAt})`

```text
┌ 项目名 · revision · 生成时间 · 只读快照 ────────────────────────┐
│ 进度 117/231 点 · 速度 13 点/天（自动） · 预计全部完成 12-16     │
│ 图例  ███ 实际   ▒▒▒ 估算   ◆ 只知完成时间   │ 今天              │
├ 搜索 · 状态 · 实际/估算 · 只看未完成 · 展开/收起 · 清除 ─────────┤
│                        12-01   12-03   12-05   12-07│  12-09     │
│ ▾ 能力扩展              ███████████████████████████│▒▒▒▒▒▒      │
│   备份恢复  5点                              ██    │             │
│   甘特图    5点                                    │▒▒▒          │
│ 未排期：阻塞 6 · 无法估算 0                                      │
└──────────────────────────────────────────────────────────────────┘
```

| 项 | 规则 |
| --- | --- |
| 区分 | 实际实心，估算斜纹加虚线边，并有文字；不只靠颜色 |
| 说明 | 页面写出速度公式、来源（自动/指定）、“串行估算，未考虑依赖、并行和休息日”、“预计完成”不含未排期任务的数量 |
| 进度 | 与`progress`命令相同；不是`ready`时按其规则显示，不给百分比 |
| 文字等价 | 每个任务有开始、结束、实际/估算的文字；无JavaScript可读 |
| 很短的任务 | 条形至少4px，文字仍是真实时间；短于1天显示时分 |
| 时间轴 | 刻度按跨度选日、周或月；标签不重叠；图内横向滚动，任务名列固定 |
| 筛选 | 命中项保留祖先；不改变日期、速度和上方统计；数量写明 |
| 其余 | 主题、键盘、`aria-live`、360px页面无横向滚动、打印、空状态、安全：同T-030、T-031 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/gantt-schedule.js` `src/gantt-view.js` `src/html-cli.js` `test/gantt-view.test.js` |
| 独立测试 | `test/gantt-schedule-acceptance.test.js` `test/gantt-cli-acceptance.test.js` |

其它`src/`文件不改，可import其导出。`buildSchedule`返回值的字段由实现决定并在文件头注释写明；独立测试通过页面文字与命令输出验证日期。测试只用临时合成项目；历史时间可在合成库中直接设定。浏览器检查与文档由主控执行。`npm test`固定清单不变。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `tasks` `estimated` `unscheduled` | 所选范围内的叶子数 |
| `pointsPerDay` | 能按公式算出就写数值，没有完成的叶子时为0；有完成的叶子但它们都没有有效点数→null。0与null都不给估算日期，页面文字区分两者 |
| 公式措辞、帮助里的命令列表 | 不规定逐字内容；帮助须含`gantt`，可含其它命令 |
| 行高 | 桌面宽度下日期占一行：同为实际或同为估算时只写一次性质；同一天只写一次日期；完整UTC时间仍在文字中 |
| “今天”线 | 贯穿整行高度，相邻行之间不断开 |
