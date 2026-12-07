# T-038：有余量时自动并行无冲突任务

| 来源 | 内容 |
| --- | --- |
| `U-AUTO-PARALLEL` | “相关接口和机器有足够余量时，可以并行跑一些无冲突的任务” |
| 主控理解 | 接口=模型/服务接口；机器=CPU、内存、磁盘；冲突按T-037判断 |

```mermaid
flowchart LR
  M["机器：CPU 内存 磁盘"] --> D{"decideSlots"}
  I["接口：近期成功/失败"] --> D
  U["用户上限"] --> D
  D -->|"还可启动n个"| Q["T-037队列：只取无冲突的任务"]
```

| 分步 | 内容 | 时机 |
| --- | --- | --- |
| A | `src/capacity.js`（本契约“判断”一节）及测试 | 现在；不改任何现有文件 |
| B | `queue start --concurrency auto` | T-037合并后，另派工 |

接口的剩余额度通常查不到：本功能只根据已发生的结果推断，并如实写明；不读取凭据，不联网，不为探测而调用模型。

## A. 判断：`src/capacity.js`

`readMachine({path})` → `{cpus,load1,memoryTotal,memoryAvailable,diskAvailable}`，字节；取不到的为`null`。Linux的可用内存取`/proc/meminfo`的`MemAvailable`，其它系统用`os.freemem()`；CPU数用`os.availableParallelism()`；Windows的`load1`为`null`；有cgroup v2上限时取更小的CPU数与内存余量。

`decideSlots({machine, running, limits, interfaces, candidates})`，纯函数 → `{start:[名称], slots, reasons:[{code,interface,detail}]}`

| 输入 | 内容 |
| --- | --- |
| `running` | `[{name,interface,startedAt}]` |
| `candidates` | `[{name,interface}]`，已按队列顺序且互不冲突、与运行中不冲突；本函数不判断冲突 |
| `interface` | pi为`pi:<provider>`，自选命令为`command:<可执行文件名>`；由调用方给出，不透明字符串 |
| `limits` | `{max,memoryPerTask,memoryReserve,diskReserve,loadPerCpu}`，缺省见下表 |
| `interfaces` | `recordResult`返回的状态 |

| 上限 | 默认 | 计算 |
| --- | --- | --- |
| `max` | 8 | `max − 运行数` |
| `loadPerCpu` | 0.75 | `floor(cpus × loadPerCpu − load1)`；30秒内启动的任务各预留1，因为负载尚未体现 |
| `memoryPerTask` / `memoryReserve` | 1 GiB / 2 GiB | `floor((可用 − 预留) / 每任务)`；30秒内启动的任务各预留一份 |
| `diskReserve` | 2 GiB | 低于则0 |
| 接口 | 起始2 | 该接口的当前上限 − 该接口运行数 |

可启动数取机器各项与`max`的最小值，再按顺序逐个检查候选的接口上限；某接口已满时跳过它的候选，继续看后面的。**没有任务在运行时至少启动1个**，除非磁盘低于预留或接口在冷却；这样不会因为机器一直忙而永远不动。`null`的机器指标：不据此增加，机器部分最多允许共2个任务。`reasons`给出每个起限制作用的因素，代码为`max` `cpu` `memory` `disk` `interface` `cooldown` `unknown`。

`recordResult(interfaces, {interface, ok, reason, finishedAt})`，纯函数，返回新状态；`interfaces`初始为`{}`：

| 结果 | 该接口的上限 |
| --- | --- |
| 成功 | 连续成功次数达到当前上限时 +1，计数归零；最高16 |
| `model_error` | 减半（至少1），冷却60秒；连续发生则加倍，最长15分钟；成功一次后冷却时长复位 |
| 其它失败 | 不变：任务自身的失败不代表接口没有余量 |

状态是可JSON往返的普通对象，字段闭合，便于队列保存。时间由调用方以UTC毫秒给出，函数内不取当前时间；`decideSlots`另接收`now`。非法输入抛`INVALID_ARGUMENT`。

## B. 接入：`queue start --concurrency auto`

| 选项 | 规则 |
| --- | --- |
| `--concurrency auto` | 用户选择后才自动并行；数字与默认1的行为、输出不变 |
| `--max-concurrency N` | 整数1–64，默认8，即`limits.max`；只能与`auto`同用，否则`INVALID_ARGUMENT` |

| 项 | 规则 |
| --- | --- |
| 候选 | 队列中`queued`且先决已结束的任务，按原顺序；冲突与先后仍由T-037决定，本步不放宽 |
| 接口名 | pi为`pi:<模型的provider>`，自选命令为`command:<可执行文件的basename>` |
| 每次调度 | `readMachine({path: DIR})` → `decideSlots` → 先落盘`running`再启动`start`中的任务；机器读数至多每秒取一次；受限时至少每5秒重新判断 |
| 任务结束 | `recordResult`，与任务结果在同一次原子替换中保存 |
| 机器变忙、接口冷却 | 只是不启动新任务，不停止运行中的任务；冷却结束后自动继续，`--exit-when-idle`不因此提前退出 |
| 读取机器失败 | 各项按`null`处理 |
| 保存 | `state.json`新增可选字段`capacity`：`{max, interfaces, reasons}`，仅`auto`写入；没有该字段的旧状态照常读取；下次用`auto`时沿用`interfaces`；以数字启动时删除该字段 |
| `status`与`start`的输出 | 仅当有`capacity`时多一个同名字段`{max, interfaces:{名称:{limit,cooldownUntil}}, reasons}`；`reasons`为最近一次判断的限制因素 |
| 损坏的`capacity` | `INVALID_STATE`，不覆盖 |
| 测试注入 | `runQueue`的第二个参数可另给`readMachine`；CLI没有注入入口 |

## 复核后的补充（A）

其它失败对接口状态完全没有影响：不改上限，也不清零或增加连续成功次数。

## 分工（B）

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/headless-queue.js` `src/headless-cli.js` `src/capacity.js`（仅修正缺陷） `test/headless-capacity.test.js` |
| 独立测试 | `test/capacity-acceptance.test.js` `test/headless-capacity-acceptance.test.js` |

只用本地合成脚本；model_error可用假的`pi`（PATH中的脚本，`sandbox:none`）或注入的`runWorker`产生。

## 分工（A）

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/capacity.js` `test/capacity.test.js` |
| 独立测试 | `test/capacity-acceptance.test.js` |

`npm test`固定清单不变。
