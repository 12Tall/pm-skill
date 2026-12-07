# 剩余天数预测

> 只读统计估算，不是承诺；不考虑依赖、人员、并行与休息日。

```mermaid
flowchart LR
  H["过去 N 个完整 UTC 日"] --> D["每日完成点数样本"]
  D --> P["精确离散分布"]
  R["所选范围剩余点数"] --> P
  P --> Q["p50 / p85 / p95"]
```

$$P(T\le n)=P(X_1+\cdots+X_n\ge R),\qquad X_i\text{ 独立且等概率取自样本日}$$

## 用法

```sh
node src/forecast-cli.js forecast --project ROOT [--root ID] [--days N]
node src/forecast-cli.js --help
```

| 参数 | 规则 |
| --- | --- |
| `--project` | 必填；目标项目根目录 |
| `--root` | 只限定“剩余”范围；速度样本仍取整个项目 |
| `--days` | `7–90` 的整数，默认 `14` |

API：

```js
import { forecastProject, forecastRemaining } from "./src/forecast.js";

const quantiles = forecastRemaining({
  dailyPoints: [0, 2, 0, 3, 1, 0, 5],
  remainingPoints: 8,
});

const report = forecastProject(projectDir, {
  rootId: null,
  days: 14,
  generatedAt: "2025-01-15T12:00:00.000Z",
});
```

## 口径

| 项 | 取法 |
| --- | --- |
| 样本日 | 生成日之前的完整 UTC 日；不早于建档日的次日 |
| 每日完成 | 当前仍为 `done` 的叶子，按最后一次进入 `done` 的登记日计有效点数 |
| 无完成日 | 记 `0`，不从样本删除 |
| 剩余叶子 | 状态不是 `done` / `cancelled`；`blocked` 计入 |
| 缺点数 | 不预测；ID 按码点排序 |
| 日期 | 生成时刻的 UTC 日加预测天数 |
| 上限 | 超过 `3650` 天时，对应天数与日期均为 `null` |

## 输出

```text
projectId · revision · rootId · generatedAt
├─ sample    from · to · days · points · activeDays
├─ remaining points · leaves · blocked · missing[]
├─ status
└─ forecast  p50 · p85 · p95
```

| 字段 | 含义 |
| --- | --- |
| `sample.points` | 样本期完成点数合计 |
| `sample.activeDays` | 完成点数大于 `0` 的样本日数 |
| `remaining.points` | 已有有效点数的剩余叶子合计 |
| `forecast.pXX` | `{days,date}`；超限为 `{days:null,date:null}` |

| `status`（按顺序） | `forecast` |
| --- | --- |
| `missing_weights` | `null` |
| `complete` | 三项均为 `0` 天、生成 UTC 日 |
| `insufficient_history` | `null`；样本 `<7` 天或活跃日 `<3` |
| `ready` | `p50`、`p85`、`p95` |

## 限制

| 项 | 值 |
| --- | --- |
| 随机数 / 模型 / 网络 | 不使用 |
| `dailyPoints` | `1–90` 个非负安全整数 |
| `remainingPoints` | `0–100000` 的整数 |
| 数据一致性 | 快照、历史、工作量同一 revision；变化时最多重读 3 次，否则 `BUSY` |
| 写计划库 | 不写 |

## 测试

```sh
node --test --test-reporter=tap \
  test/forecast.test.js test/forecast-acceptance.test.js
npm test
```
