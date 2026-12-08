# 依赖、负责人和并行排期

只读估算计划叶子的开始、结束和等待对象；不写计划库、不派工，也不是交付承诺。

```mermaid
flowchart LR
  D[(计划库)] --> L[叶子、点数、依赖、负责人]
  L --> S[全项目排期]
  S --> F{--root?}
  F -->|否| A[全部结果]
  F -->|是| B[只筛选输出；日期不重算]
```

## 用法

```sh
node src/schedule-cli.js plan --project ROOT [--root ID] [--workers N] [--points-per-day X]
node src/schedule-cli.js --help
```

API：

```js
import { planSchedule } from "./src/schedule.js";

const report = planSchedule(projectDir, {
  rootId: null,
  workers: 2,
  pointsPerDay: 3,
  generatedAt: "2025-01-15T00:00:00.000Z",
});
```

| 选项 | 规则 |
| --- | --- |
| `--root ID` | 排期仍按整个项目计算，只筛选结果；不存在时报`NOT_FOUND` |
| `--workers N` | 并行位置数，整数`1–64`；默认是待排叶子上不同负责人的数量，最少为1 |
| `--points-per-day X` | 每个并行位置每天的点数；正数、最多3位小数、最大1000 |
| 未指定速度 | 甘特网页的全项目自动速度除以`workers`；自动速度为0或不可用时不给日期 |

## 公式

$$v_{all}=\frac{\text{已完成叶子的有效点数}}{\max(1,\ \text{建档到生成时刻的天数})}$$

$$v_{slot}=\begin{cases}
\text{指定速度}, & \text{给了 --points-per-day}\\
v_{all}/\text{workers}, & \text{否则}
\end{cases}
\qquad
\text{工期}_i=\frac{\text{点数}_i}{v_{slot}}$$

这样自动模式下的总产能仍为`v_all`。进行中的任务也按全部点数估算剩余工期。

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
| 时间 | UTC连续时间；不考虑工时、休息日、节假日或已完成的部分 |

未排期原因按下表从上到下取第一个：

| 原因 | 条件 |
| --- | --- |
| `blocked` | 叶子状态是`blocked` |
| `missing_points` | 没有有效的已确认点数 |
| `no_velocity` | 自动或指定速度不可用 |
| `cycle` | 展开父级依赖后，该待排叶子位于依赖环中 |
| `waiting_unscheduled` | 至少一个上游不能满足 |

## 小例子

生成时刻为`2025-01-01T00:00:00.000Z`，`workers=2`，每位置速度为`1点/天`：

```mermaid
flowchart LR
  A["A · 甲 · 2点"] --> C["C · 乙 · 1点"]
  B["B · 甲 · 1点"]
```

| 任务 | 约束 | 开始 | 结束 |
| --- | --- | --- | --- |
| A | 最高优先级 | 01-01 | 01-03 |
| B | 与A同为负责人甲 | 01-03 | 01-04 |
| C | 等A；负责人乙 | 01-03 | 01-04 |

A结束时先释放负责人甲和并行位置，因此B与C可在同一时刻开始。

## 输出

```text
projectId · revision · rootId · generatedAt
workers · pointsPerDay · velocitySource · finishAt
tasks[]        id · title · state · owner · points · start · end · waitsFor[]
unscheduled[]  id · title · state · owner · points · reason · waitsFor[]
```

| 排序 | 规则 |
| --- | --- |
| `tasks` | 先按`start`，相同开始时间再按排期优先级 |
| `unscheduled` | 计划树顺序 |
| `waitsFor` | 对该叶子生效且状态不是`done`的上游节点ID；去重后按码点排序 |
| `velocitySource` | `specified`、`automatic`或`unavailable`；`pointsPerDay`不可用时为`null` |

`start`、`end`、`generatedAt`和`finishAt`都是UTC ISO时间，含毫秒。所选范围没有任务时返回空数组和`finishAt:null`。

## 限制

| 项 | 边界 |
| --- | --- |
| 数据 | 节点、工作量、依赖和负责人来自同一个只读事务 |
| 规模 | 支持计划库现有节点规模与最多5000条、涉及1000个节点的依赖；树与依赖环分析不用递归 |
| 确定性 | 不使用随机数、网络或模型；相同数据库、选项与`generatedAt`得到相同输出 |
| 不包含 | 工时、费用、休息日、关键路径承诺、自动派工、状态修改 |

## 测试

```sh
node --test --test-reporter=tap \
  test/schedule.test.js test/schedule-acceptance.test.js
npm test
```
