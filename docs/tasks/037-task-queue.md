# T-037：运行中插入任务、冲突与保持

| 来源 | 内容 |
| --- | --- |
| `U-008` / `P-033` | 无冲突继续；有冲突保留现场，只停受影响部分，由用户决定；不取消当前任务 |
| `U-HEADLESS-GENERAL` | 无头能力通用，命令、时间、任务由用户选 |
| `U-PARALLEL-START` | 用户要求并行开始任务；选本项是主控建议 |

```mermaid
flowchart TD
  N[新任务] --> C{"与运行中或等待中的任务<br/>可能写同一位置?"}
  C -->|否| Q[排队 → 有空位就运行]
  C -->|是| D["needs_decision：新任务不启动<br/>受影响的等待任务 held"]
  D -->|after| A[冲突任务结束后运行]
  D -->|first| B["先运行新任务，held的随后<br/>（仅当冲突任务都未启动）"]
  D -->|drop| X[撤回新任务]
```

**正在运行的任务从不暂停、终止或修改。** 能保持的只有未启动的任务；本工具没有安全暂停进程的能力，并如实报告。

## 命令：`headless-cli.js queue …`

| 命令 | 作用 |
| --- | --- |
| `queue start --dir DIR [--file JOBS.json] [--concurrency N] [--exit-when-idle]` | 运行队列；DIR不存在则创建0700，存在则须是本工具的队列目录 |
| `queue add --dir DIR --file JOBS.json` | 插入一个或多个任务；运行器不在时也可以，下次start处理 |
| `queue decide --dir DIR --job NAME --action after\|first\|drop` | 处理`needs_decision` |
| `queue hold --dir DIR --job NAME` / `queue resume …` | 用户主动保持/恢复未启动的任务 |
| `queue retry --dir DIR --job NAME` | 重新排队`interrupted`或`failed`的任务，并重新检查冲突 |
| `queue status --dir DIR` | 只读，单行JSON |

| 项 | 规则 |
| --- | --- |
| 任务 | 与`jobs`相同的形状，另加可选`writes`：路径数组，相对`cwd`；`[]`表示不写；`name`在整个队列内唯一，重复→`INVALID_ARGUMENT`且整批不加入 |
| 输出目录 | DIR不得在任何任务的`cwd`或`writes`内 |
| 命令结果 | `add` `decide` `hold` `resume` `retry`等运行器处理后返回单行JSON：各任务的新状态与冲突；运行器不在时由命令自己在锁内处理 |
| 等待 | 运行器10秒内没有应答→`BUSY`，并撤回该请求；已被处理则返回真实结果 |
| 错误 | stderr单行`{"error":{"code","message"}}`、stdout空、退出1；未知任务→`NOT_FOUND`；状态不允许→`INVALID_STATE` |
| `run` `jobs` | 行为、输出、字段不变；`jobs`文件里的`writes`仍被拒绝 |

## 冲突：`src/task-conflict.js` 导出 `findConflicts(newJob, others)`（纯函数）

| 写入范围 | 取值 |
| --- | --- |
| 有`writes` | 这些路径 |
| pi `read-only` | 空；同时给出非空`writes`→`INVALID_ARGUMENT` |
| 其它 | 未知，按整个`cwd`计，标`declared:false` |

两个范围中有相同路径，或一个是另一个的祖先（按路径段）→冲突。路径先解析符号链接，不存在的部分取最近的已存在祖先。只比较写与写；读不检查，文档写明。结果：`[{job,paths,declared}]`，顺序确定。这是声明的比较，不是沙箱。

## 状态

```text
queued ─► running ─► done | failed
  │  ▲        └─(运行器被强杀)─► interrupted ─retry─► queued
  ▼  │
 held      needs_decision ─after/first─► queued（带先后）    drop/撤回 ─► dropped
```

| 情况 | 规则 |
| --- | --- |
| 同批任务互相冲突 | 按文件顺序先后运行，不需要决定 |
| 与运行中的任务冲突 | `needs_decision`；`first`→`CANNOT_PAUSE`，说明哪个任务在运行 |
| 与未启动的任务冲突 | `needs_decision`，那些任务变为`held`（原因=新任务名）；决定后自动恢复；在决定前刚好已启动的，以实际状态为准 |
| 与`needs_decision` `interrupted`冲突 | 同样需要决定；`interrupted`的进程可能仍在，按运行中对待，直到`retry`或`drop` |
| 冲突的任务自行结束 | 仍等用户决定，不自动启动 |
| 不相关的任务 | 照常启动和运行，不受影响 |
| 用户`hold` | 只对`queued`；对`running`→`CANNOT_PAUSE` |
| `drop` | 用于`needs_decision` `interrupted`；不用于运行中 |
| 运行器收到SIGINT/SIGTERM | 不再启动新任务，等运行中的任务自行结束后退出；第二次信号才按`jobs`的方式停止它们，记为`failed`/`stopped` |
| 运行器被强杀 | 下次`start`把`running`记为`interrupted`，不自动重跑 |
| 不自动重试 | 失败不影响其它任务；等待它的`after`任务照常运行 |

## 现场

`DIR/state.json`（0600）：`{"contract":"pm.task-queue","version":1,...}`，每次状态变化原子替换，先落盘再启动进程；含任务、状态、原因、先后、冲突、开始结束时间、结果；不含prompt正文和环境变量（prompt另存0600文件，`promptFile`在启动时读取）。输出写`DIR/out/<name>-<次数>.txt`与`.stderr.txt`。同一DIR只能有一个运行器，锁随进程死亡可识别（PID与启动时间），不误删活动的锁。未知版本或损坏的state→`INVALID_STATE`，不覆盖。

`status`：`{dir,runner:{active},jobs:[{name,state,reason,conflicts,after,startedAt,finishedAt,ok,out}],needsDecision:[名称]}`。

`start`的stdout每次状态变化一行JSON；`--exit-when-idle`：没有`queued`或`running`时退出，仍有`needs_decision`或`held`时退出码3，有失败为2，否则0。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/task-conflict.js` `src/headless-queue.js` `src/headless-cli.js` `test/headless-queue.test.js` |
| 独立测试 | `test/headless-queue-acceptance.test.js` `test/task-conflict-acceptance.test.js` |

`src/headless.js`与`src/headless-jobs.js`只可增加导出，不改行为。测试只用本地合成脚本，不调用模型与网络。真实pi演练与文档由主控执行。`npm test`固定清单不变。

## 复核后的补充

| 情况 | 规则 |
| --- | --- |
| 运行器自身出错（状态写入失败、stdout断开等） | 不再启动新任务，不终止运行中的任务；等它们自行结束，尽量保存结果，再以错误退出。只有第二次SIGINT/SIGTERM才终止 |
| stdout断开（EPIPE） | 只停止输出，队列照常运行 |
| 第一次信号 | 不要求改写`state.json` |
| 间接冲突 | 两个任务各自与第三个冲突、但彼此不冲突时，不互相保持 |
| 不存在的写入路径 | 解析最近的已存在祖先的符号链接，再接上剩余路径段后比较：同一目录下两个不同的新文件不冲突，相同或互为祖先的冲突 |
| 没有活动的运行器而状态是`running` | 无论锁文件是否还在，下次`start`或修改命令都先记为`interrupted`（例如磁盘满时结果没能保存） |
| 已保存的请求 | 状态已落盘后即使通知失败，也回复成功 |
