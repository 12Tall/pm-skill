# T-069：按依赖、负责人与并行排期

来源：`U-BUILD-FOUR`；计划项`E-SCHEDULE`。

```mermaid
flowchart LR
  D[("计划库")] -->|"叶子、点数、依赖、负责人"| S["schedule-cli.js plan"] --> J["JSON：每个任务的开始、结束、在等谁"]
```

只读估算，不写计划库，不派工，不是承诺。现有甘特网页与`src/gantt-schedule.js`的输出不变。

## 1. 命令

```sh
node src/schedule-cli.js plan --project ROOT [--root ID] [--workers N] [--points-per-day X]
node src/schedule-cli.js --help
```

| 选项 | 规则 |
| --- | --- |
| `--root` | 只筛选输出；排期总是按整个项目计算，日期与不加时相同；不存在→`NOT_FOUND` |
| `--workers` | 同时进行的任务数，整数1–64；默认`max(1, 待排叶子上不同负责人的数量)` |
| `--points-per-day` | **每个并行位置**每天的点数；正数，至多3位小数，规则同甘特网页 |
| 默认速度 | 甘特网页的自动速度 ÷ `workers`，使总产能等于历史速度；自动速度为0或`null`时不给日期 |

API：`src/schedule.js`导出`planSchedule(projectDir, {rootId, workers, pointsPerDay, generatedAt})`，省略的为`null`；CLI用当前时刻作`generatedAt`。所有数据在同一个读事务里读取。未知、重复、缺值的选项→`INVALID_ARGUMENT`；其它错误码、错误JSON形状、退出码同`src/forecast-cli.js`。

## 2. 规则

| 项 | 规则 |
| --- | --- |
| 待排叶子 | 状态`planned`或`in_progress`的叶子；工期 = 点数 ÷ 每位置速度 |
| 负责人 | 叶子自己登记的负责人；没有则取最近的有负责人的祖先；都没有为`null` |
| 同一负责人 | 同一时刻至多1个任务；已经`in_progress`的也按顺序逐个排 |
| 无负责人 | 只受`workers`限制 |
| 依赖 | 计划库中保存的依赖；边的任一端可以是父节点：后置为父节点时对其全部叶子生效 |
| 前置何时满足 | 前置`done`：立即；否则等它的全部待排叶子结束；前置的叶子都已`done`或`cancelled`而它自己未关闭：视为立即满足 |
| 前置不能满足 | 前置自身`cancelled`，或它含有`blocked`或未能排期的叶子 |
| 算法 | 从`generatedAt`开始；每个时刻按优先顺序逐个检查，前置已满足、负责人空闲、有空位就开始；然后前进到最近的结束时刻。同一时刻先释放再开始 |
| 优先顺序 | 先`in_progress`后`planned`，各按计划树顺序 |
| 没有考虑 | 休息日、工时、已完成的部分（进行中按全部点数） |

| 不排期的原因（按此顺序取第一个） | 条件 |
| --- | --- |
| `blocked` | 叶子状态为`blocked` |
| `missing_points` | 没有已确认点数 |
| `no_velocity` | 没有可用速度 |
| `cycle` | 按父子展开后，它处在依赖环中 |
| `waiting_unscheduled` | 某个前置不能满足 |

## 3. 输出

```text
projectId · revision · rootId · generatedAt(ISO UTC) · workers · pointsPerDay(每位置，或null) · velocitySource("specified"|"automatic"|"unavailable")
finishAt(所选范围最晚结束，或null)
tasks[]        id title state owner points start end waitsFor[]     按 start、再按优先顺序
unscheduled[]  id title state owner points reason waitsFor[]        按计划树顺序
```

`waitsFor`：对该叶子生效且状态不是`done`的前置节点ID（含继承自祖先的），去重，按码点排序。`start`/`end`为ISO UTC毫秒。空计划返回空数组与`finishAt:null`，不是错误。相同输入与`generatedAt`输出完全相同。最多支持计划库已有的节点与依赖上限，不用递归。

## 4. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/schedule.md` | 新建，以图表为主：用法、公式、规则、一个小例子、限制、测试命令 |
| `docs/gantt-view.md` | 只加一行，指向能考虑依赖与并行的命令 |
| `README.md` `SKILL.md` `docs/testing.md` | 加入口；“未实现”处的“工时、资源排期”改为只剩“工时与休息日排期” |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/schedule.js` `src/schedule-cli.js` `test/schedule.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/schedule-acceptance.test.js`：各表各行，只用公开API与CLI，合成临时项目 |
