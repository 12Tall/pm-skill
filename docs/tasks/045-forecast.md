# T-045：按实际完成速度预测剩余天数（E3切片4）

来源：`IMPR-E3`，`U-ADD-MORE-TASKS-4`。只读；结果是统计估算，不是承诺；不考虑依赖、人员、休息日，不写计划库。

$$P(T \le n) = P(X_1 + \dots + X_n \ge R) \qquad X_i \text{ 独立、等概率取自过去每天的完成点数}$$

## 命令与API

`node src/forecast-cli.js forecast --project ROOT [--root ID] [--days N]`，标准输出一行JSON；错误格式、退出码、`--help`同`backup-cli.js`。

`src/forecast.js`：`forecastRemaining({dailyPoints, remainingPoints})`（纯函数，精确计算分布，不用随机数）→ `{p50,p85,p95}`；`forecastProject(projectDir, {rootId, days, generatedAt})`。CLI的`generatedAt`为当前时间。

| 项 | 规则 |
| --- | --- |
| 样本日 | `generatedAt`所在UTC日之前的N个完整UTC日；`days`整数7–90，默认14；只取建档日的次日及以后 |
| 每天完成点数 | 当前为`done`的叶子，按**最后一次**变为`done`的登记时间（取法同[T-036](036-html-gantt.md)）计入有效点数；没有完成的日子为0 |
| 速度范围 | 总是整个项目；`rootId`只决定剩余范围 |
| 剩余 | 范围内状态不是`done`/`cancelled`的叶子的有效点数；`blocked`也计入，另列数量 |
| `pXX` | 使`P(T≤n)`不小于该概率的最小整数天数n；剩余为0时都是0；超过3650天为`null` |
| 读取 | 快照、历史、工作量来自同一revision；期间变化则重读，最多3次，之后`BUSY` |

输出`{projectId, revision, rootId, generatedAt, sample:{from,to,days,points,activeDays}, remaining:{points,leaves,blocked,missing}, status, forecast}`。`from` `to`为`YYYY-MM-DD`，没有样本时为`null`；`missing`为缺点数的剩余叶子ID，按码点排序。

| `status`（按此顺序取第一个成立的） | `forecast` |
| --- | --- |
| `missing_weights`：`missing`不为空 | `null`，不推算 |
| `complete`：没有剩余叶子 | `{p50:{days:0,date},…}` |
| `insufficient_history`：样本少于7天，或有完成的日子少于3天 | `null` |
| `ready` | `{p50,p85,p95}`，每项`{days,date}`；`date`为`generatedAt`的UTC日加`days`；超限时两者都为`null` |

`rootId`不存在→`NOT_FOUND`；非法输入→`INVALID_ARGUMENT`。纯函数：`dailyPoints`为1–90个非负安全整数，`remainingPoints`为0–100000的整数；全为0且有剩余时各项为`null`。同一输入输出字节相同。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/forecast.js` `src/forecast-cli.js` `test/forecast.test.js` `docs/forecast.md` |
| 独立测试 | `test/forecast-acceptance.test.js` |

不改现有文件。`docs/forecast.md`：中文，少文字，用图、公式、表格，写明用法、字段、限制、测试命令。测试用手算的小分布核对。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `missing`不为空时的`remaining.points` | 范围内剩余叶子的已知有效点数之和（整数，不是`null`）；`leaves`仍含缺点数的叶子；测试只接受这一种 |
