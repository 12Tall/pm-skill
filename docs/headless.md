# 无头子智能体

```mermaid
flowchart LR
  U[用户] --> R["run：一个任务"]
  U --> NP["node-prompt：预览计划任务说明"]
  U --> J["jobs：多任务 / 循环"]
  J --> R
  R -->|via: pi| P["pi（默认bwrap沙箱）"]
  R -->|via: agent| A["登记命令（无本工具沙箱）"]
  R -->|"-- 自选命令"| C["任意CLI / 脚本"]
  P --> O[输出文件 + JSON结果]
  A --> O
  C --> O
```

| 类别 | 参考 |
| --- | --- |
| 接口契约 | [T-026][h-026-headless-evolution]、[T-027][h-027-general-headless] |
| └─&nbsp;接口契约 | [T-062][h-062-any-agent]、[T-086][h-086-shared-run-control] |
| 派工思路 | [nagi-studio/skills team](https://github.com/nagi-studio/skills/tree/main/skills/rookie/team)（MIT） |

## 选哪种

| | `via: pi` | `via: agent` / `-- COMMAND` |
| --- | --- | --- |
| 写法 | `--model P/ID [--effort E]`、`--kind K --project ROOT`，或`--node ID --project ROOT` | `kind`/已登记节点类型解析登记命令，或显式`-- COMMAND ARGS...` |
| CLI | pi | 任意命令；`agent`参数以对应工具文档为准 |
| 权限 | `read-only`：只读工具+只读挂载；`write`：可改`cwd` | 由命令自己的参数和权限决定；模式名不保证权限 |
| 沙箱 | `bwrap`（默认，仅Linux）或`none` | 无本工具沙箱；`agent`明确要求`bwrap`会拒绝 |
| 任务说明 | 显式模型/`kind`须给`--prompt-file`；`node`自动生成且补充文件可省略 | agent同左；`{prompt}`走argv，否则走stdin；显式命令仍可不填 |
| 成功条件 | 退出0 ∧ 会话正常结束 ∧ 实际模型匹配 ∧ 有回复 | 登记的agent：退出0且有非空白回复；显式`-- COMMAND`：退出0 |

## `run`：一个任务

```sh
H=/绝对路径/pm-skill/src/headless-cli.js

# pi，只读；显式模型与强度
node $H run --cwd /repo --out /tmp/a.md --prompt-file task.txt \
  --model openai-codex/gpt-5.6-sol --effort high --mode read-only

# 按已确认的任务类型解析（via: pi或agent；cli可省略）
node $H run --cwd /repo --out /tmp/kind.md --prompt-file task.txt \
  --kind write --project /project --mode write

# 按计划叶子节点派工；类型须先kind.set，补充说明可省略
node $H run --node T-001 --project /project --cwd /repo --mode write \
  --out /tmp/node.md --prompt-file extra.txt
node $H node-prompt --node T-001 --project /project

# Claude Code，计划模式
node $H run --cwd /repo --out /tmp/b.md --prompt-file task.txt -- \
  claude -p --permission-mode plan {prompt}

# 任意脚本，不限时
node $H run --cwd /repo --out /tmp/c.txt --timeout 0 -- npm test
```

| 选项 | 取值 | 默认 |
| --- | --- | --- |
| `--timeout` | 秒，`0`=不限时 | 1800 |
| `--out` | 新文件，在`--cwd`之外 | 必填 |
| `--sandbox` | `bwrap` / `none`；agent只接受省略或`none` | pi=`bwrap`；agent=无沙箱 |
| `--effort` | `low` / `medium` / `high` / `xhigh` / `max`；仅显式`--model` | 省略 |
| `--kind` + `--project` | 代替`--model`；任务类型由派工者明确填写 | 省略 |
| `--node` + `--project` | 代替`--kind`；读取节点已登记类型并生成任务说明，见[按计划任务派工](node-dispatch.md) | 省略 |
| `--control-dir` | 可选控制目录（非符号链接、不与`--cwd`/`--out`重叠）；启用`control`通道 | 省略（不建控制目录） |
| `--cgroup-root` | 可选、仅Linux；须与`--control-dir`同用，指向用户已委派的cgroup v2严格子目录 | 省略（保持C1路径） |

## `jobs`：多任务与循环

```mermaid
flowchart LR
  F[jobs.json] --> V{校验} -->|通过| N["第n轮：同时最多C个"]
  N --> S[写结果] --> Q{停止?}
  Q -->|否| I["等待I秒"] --> N
  Q -->|是| E[summary]
  V -->|不通过| X[退出1]
```

```json
{"jobs": [
  {"name": "review", "cwd": "/repo", "promptFile": "review.txt",
   "cli": "pi", "model": "openai-codex/gpt-5.6-sol", "effort": "high", "mode": "read-only"},
  {"name": "write", "cwd": "/repo", "promptFile": "write.txt",
   "kind": "write", "project": "/project", "mode": "write"},
  {"name": "planned", "cwd": "/repo", "node": "T-001",
   "project": "/project", "mode": "write"},
  {"name": "second-opinion", "cwd": "/repo", "promptFile": "review.txt",
   "command": ["claude", "-p", "--permission-mode", "plan", "{prompt}"]},
  {"name": "tests", "cwd": "/repo", "command": ["npm", "test"], "timeoutSeconds": 0}
]}
```

| 想要 | 命令（前缀`node $H jobs --file jobs.json --out-dir /tmp/run1`） |
| --- | --- |
| 依次跑一遍 | （无） |
| 3个同时跑 | `--concurrency 3` |
| 跑5轮，间隔60秒 | `--repeat 5 --interval 60` |
| 一直循环，Ctrl-C停止 | `--repeat 0` |
| 循环，总共2小时 | `--repeat 0 --max-time 7200` |
| 失败就停 | `--stop-on-fail` |
| 启用运行中控制通道 | `--control-dir /tmp/ctrl1`（目录须在`--out-dir`与所有job的`cwd`之外） |
| 强化覆盖setsid后台成员 | 追加`--cgroup-root /sys/fs/cgroup/user.slice/.../delegated`；目录须已由用户委派 |

没有提前停止时的总时间（`N`任务数，`C`并发，`R`轮数，`I`间隔，`t̄`平均用时）：

$$T \approx R \cdot \lceil N / C \rceil \cdot \bar t + (R-1) \cdot I$$

```
/tmp/run1/
├── results.jsonl              每个任务一行
└── round-1/
    ├── review.txt             输出
    └── review.stderr.txt      有错误输出时才有
```

| [常设安全约束](constraints.md#常设安全约束) | 规则 |
| --- | --- |
| `--node` | 注入本节点、祖先与全局适用的已确认约束；不启动安全专项 |
| `--kind`与任务文件的`kind` | `write`、`test`、`review`追加已确认的全局`SEC-`约束；局部任务用`node`，不按正文推测范围 |
| ├─&nbsp;`run`、`jobs` | 任务解析时固定，重复轮次仍重读`promptFile`；合并后超过100000字节报错，不截断约束 |
| └─&nbsp;`queue` | 入队时固定；外部提示仍在运行时读取。约束快照与内联提示一样私存，状态文件不含正文 |
| 约束变更 | 已解析的派工不会自行刷新；继续前重新核对，有冲突先暂停受影响任务，重新派工须重做授权检查 |
| 直接指定模型或命令 | 无项目上下文，不自动读库。派工者在合同中写明适用约束，库内验证方法不构成执行授权 |

| `promptFile`与任务解析 | 规则 |
| --- | --- |
| `promptFile` | 每轮重新读取；循环运行中改文件，下一轮生效 |
| 含`kind`或`node`的整份任务文件 | 第一个进程启动前解析一次 |
| 任一节点或配置错误 | 整份都不启动 |
| 节点的计划部分 | 只生成一次，以后各轮不变 |
| 完整规则 | 见[按计划任务派工](node-dispatch.md) |

## `control`：共享运行控制（`--control-dir`）

```mermaid
flowchart LR
  C["control status / hold / resume --dir DIR"] -->|原子请求| D["DIR（control.json · lock · requests/ · responses/）"]
  R["run / jobs --control-dir DIR"] <-->|串行处理 + 原子快照| D
  R -->|detached IPC 托管子进程| W["runWorker + process-freeze.js"]
  W -.->|父运行器 SIGKILL / IPC disconnect| F["自动 SIGCONT 恢复冻结树（不强杀）"]
```

```sh
node $H run  --cwd /repo --out /tmp/a.txt --control-dir /tmp/ctrl1 -- npm test
node $H jobs --file jobs.json --out-dir /tmp/run1 --control-dir /tmp/ctrl1
node $H run --cwd /repo --out /tmp/b.txt --control-dir /tmp/ctrl2 --cgroup-root "$CGROUP_ROOT" -- npm test
node $H queue start --dir /tmp/q1 --cgroup-root "$CGROUP_ROOT"
node $H control status --dir /tmp/ctrl1
node $H control hold   --dir /tmp/ctrl1 [--job NAME]   # run 可省略 --job（等价于 "run"）；jobs 必填
node $H control resume --dir /tmp/ctrl1 [--job NAME]
```

委派目录须由用户/管理员预先提供；工具不会调用提权命令。常见的手工准备方式是在用户终端中进入带委派的scope（具体路径由系统配置决定）：

```sh
systemd-run --user --scope -p Delegate=yes bash
# 在该shell中选择一个可写的cgroup v2严格子目录作为 CGROUP_ROOT
```

| 契约 / 规则 | 说明 |
| --- | --- |
| 不传`--control-dir` | `run`与`jobs`完全走原路径，不建控制目录，参数、文件与退出码逐字节不变 |
| 闭合输出：`control status` | 输出`pm.run-control` v1；只读 |
| ├─&nbsp;运行器死亡 | 返回内存视图`state:"interrupted"`且省略`pausedAt` |
| └─&nbsp;`hold`/`resume` | 输出`pm.run-control-result` v1 |
| 闭合错误码：参数/状态/查找 | `INVALID_ARGUMENT`、`INVALID_STATE`、`NOT_FOUND` |
| ├─&nbsp;锁或超时 | `BUSY`：双运行器锁冲突或10秒请求超时 |
| ├─&nbsp;暂停与过期 | `CANNOT_PAUSE`、`STALE_CONTROL`（过期`runId`） |
| └─&nbsp;cgroup | `CGROUP_UNAVAILABLE`：`--cgroup-root`严格校验或迁入失败；不降级 |
| 跨平台能力 | `jobs`未启动`waiting`↔`held`在**所有平台**可用（不占并发槽、不阻塞其它任务）；**运行中**暂停仅Linux支持，非Linux返回`CANNOT_PAUSE`且任务继续运行 |
| 并发 | 已暂停`running`任务继续占并发槽；本轮有`held`任务时不静默跳轮 |
| ├─&nbsp;`--interval` | 仍响应`control`且保持上轮终态；`hold`/`resume`报`INVALID_STATE` |
| └─&nbsp;进入第`r`轮 | 原子重置 |
| `--stop-on-fail` | 本轮未启动`waiting`/`held`标为`stopped`；不写`results.jsonl` |
| ├─&nbsp;控制 | 继续接受`control resume` |
| └─&nbsp;`--max-time` | 到期恢复并终止全部运行/暂停任务；未启动项标`stopped` |
| 第1次`SIGINT`/`SIGTERM`且有暂停任务 | 仅警告一次；不强杀；可`resume` |
| ├─&nbsp;`run`结果 | 若`ok:true`，退出`0` |
| ├─&nbsp;无暂停任务或第2次信号 | 终止并退出`2` |
| └─&nbsp;运行器被`SIGKILL` | 托管子进程自动`SIGCONT`恢复；不留`T`态进程 |
| 安全：控制目录及内部文件 | 禁用符号链接；不得与`cwd`/`--out`/`--out-dir`重叠或含异物 |
| └─&nbsp;校验顺序 | 路径校验与锁早于`outDir`创建和`--out`落盘 |

契约：[T-086][h-086-shared-run-control]、[T-087][h-087-cgroup-v2-pause]。

## `queue`：运行中插入任务

`jobs`的任务在开始前就定好；`queue`可以在运行中加任务，并检查会不会写同一位置。

```mermaid
flowchart TD
  N[add新任务] --> C{"与运行中或等待中的任务<br/>可能写同一位置?"}
  C -->|否| Q[排队，有空位就运行]
  C -->|是| D[needs_decision：等你决定]
  D -->|after| A[等冲突任务结束后运行]
  D -->|first| B[先运行它，仅当冲突任务都没启动]
  D -->|drop| X[撤回]
  R["running：Linux queue任务"] -->|hold：冻结任务进程| P["running + pausedAt"]
  P -->|resume| R
```

```sh
node $H queue start  --dir /tmp/q1 --file jobs.json --concurrency 2     # 一直运行，Ctrl-C停止
node $H queue add    --dir /tmp/q1 --file more.json                     # 另一个终端
node $H queue status --dir /tmp/q1
node $H queue hold   --dir /tmp/q1 --job review
node $H queue resume --dir /tmp/q1 --job review
node $H queue decide --dir /tmp/q1 --job urgent --action after
```

| `queue`任务 | 规则 |
| --- | --- |
| 基本写法 | 同`jobs`；不支持`node` |
| `writes` | 可加`["src/a.js", "docs"]`；相对`cwd`；`[]`表示不写 |
| `kind`解析 | 加入时解析 |
| ├─&nbsp;pi | 保存模型与强度 |
| ├─&nbsp;agent | 保存替换好的命令并保留`{prompt}` |
| └─&nbsp;后续配置修改 | 不影响已加入任务 |

| 没写`writes` | 按什么算 |
| --- | --- |
| pi `read-only` | 不写 |
| agent / 其它命令 | 整个`cwd`，所以同目录的任务都算冲突 |

只比较声明的写入位置：不检查读，也不阻止任务写别处。

| 命令 | 作用 |
| --- | --- |
| `hold` / `resume` | 保持/恢复未启动任务；或冻结/恢复符合下表的运行中任务 |
| `retry` | 重新排队`failed`或`interrupted`的任务 |
| `start --exit-when-idle` | 没有可运行的任务就退出：0成功，2有失败，3还有等你处理的；暂停任务不算空闲 |

| 运行中的目标 | `hold`结果 |
| --- | --- |
| Linux，pi（`bwrap`/`none`）、agent或其它命令，且任务进程已启动 | `SIGSTOP`冻结下表范围；`state`仍为`running`，另有ISO UTC的`pausedAt` |
| 非Linux、尚未启动或正在结束 | `CANNOT_PAUSE`并写明原因；任务不受影响 |
| 已暂停 | `INVALID_STATE` |
| `decide --action first`遇到运行中或已暂停的冲突任务 | `CANNOT_PAUSE`；不会在对方可能写到一半时抢占 |

| 冻结规则 | 行为 |
| --- | --- |
| 任务session | 每个任务进程以新session启动；队列程序和独立监看进程不在该session内 |
| 范围 | 反复冻结仍是任务后代的进程，以及仍属于任务session的进程；父进程退出后，同session进程仍会冻结 |
| 核对 | 按`/proc`核对PID启动时间与session归属；僵尸除外；另开进程组但仍是后代的进程也包含在内 |
| 时限 | 3秒内未确认全部停止且没有新目标，或检查/发信号出错，就恢复本次已冻结的进程并返回`CANNOT_PAUSE` |
| 已知限制 | 详见[暂停限制](#暂停限制) |
| 资源与冲突 | 暂停任务仍占并发位置和写入位置；内存不释放 |
| 超时 | 暂停时间不计入`timeoutSeconds`，恢复后继续使用剩余时间；`durationMs`仍含暂停时间 |
| 完成 | 暂停时任务若消失或结束，照常记录结果并去掉`pausedAt` |

| 队列停止 | 行为 |
| --- | --- |
| 第一次Ctrl-C | 不再启动新任务；若有暂停任务，stderr提示任务名以及“resume or press Ctrl-C again”，并继续接受`resume` |
| 第二次Ctrl-C | 先恢复再终止暂停任务，记为`failed`/`stopped`，不留下冻结进程 |
| 队列程序被强杀 | 独立监看进程恢复被冻结的进程，再按现有规则结束任务；下次启动把任务记为`interrupted`并去掉`pausedAt` |

### 暂停限制

| 类别 | 边界 |
| --- | --- |
| 平台边界 | 未传`--control-dir`时`run`/`jobs`不开启控制通道；非Linux运行中任务返回`CANNOT_PAUSE`；未启动任务仍可保持 |
| C2严格模式 | 显式`--cgroup-root`时要求Linux、cgroup2fs、可写委派、domain子树及活体迁入/冻融探测；失败报`CGROUP_UNAVAILABLE`，绝不降级或自动提权 |
| C2范围 | 任务代码经Gate Shim在执行前迁入专属子组，故脱离父进程并`setsid()`的本机后台成员仍可冻融；控制器留在组外 |
| 安全边界 | cgroup不是同UID恶意进程安全沙箱；任务若可迁出父组或转交远端服务，不能保证全部暂停；外部永久撤销写权限时不能保证解冻 |
| 已知风险 / 未测 | 暂停可能断开模型或agent网络连接 |
| ├─&nbsp;Claude Code 2.1.340 | 只实测暂停约45秒后正常完成1次 |
| ├─&nbsp;其它agent | 未测 |
| └─&nbsp;pi恢复后 | 可能重试或以`model_error`失败 |
| 已知风险 | 运行中的命令恢复后可能重跑，也可能不重跑但任务仍显示成功；不要暂停有不可重复副作用的命令，验收须核对实际结果 |
| 已知限制 | 暂停不释放内存；电脑重启后现场丢失 |

| 实测（Linux x64，pi真实任务，各1次） | 任务结果 | 被冻结的命令（应写40行） |
| --- | --- | --- |
| 直接冻结进程：命令中60秒，模型回复前后200秒 | 成功 | 中断后重跑，共45行 |
| `queue hold`/`resume`：命令中170秒，任务时限150秒 | 成功，暂停不计入时限 | 中断后**没有重跑**，只有5行 |

| 队列文件与契约 | 位置 |
| --- | --- |
| 输出 | `DIR/out/` |
| 状态 | `DIR/state.json` |
| T-037 | [任务队列][h-037-task-queue] |
| T-070 | [队列暂停][h-070-queue-pause] |
| T-077 | [更多暂停][h-077-pause-more] |

### 有余量时自动并行

```sh
node $H queue start --dir /tmp/q1 --file jobs.json --concurrency auto --max-concurrency 6
```

```
可启动数 = min( 上限 − 运行数, CPU余量, 内存余量, 磁盘余量, 接口余量 )      只取互不冲突的任务
```

| 余量 | 怎么算 |
| --- | --- |
| 上限 | `--max-concurrency`，1–64，默认8 |
| CPU | 核数 × 0.75 − 1分钟负载 |
| 内存 | 每个任务留1 GiB，另留2 GiB |
| 磁盘 | 队列目录所在磁盘少于2 GiB就不启动 |
| 接口（同一模型服务商或同一命令） | 从2个开始；连续成功就加1，最多16；`model_error`减半并冷却1–15分钟 |

| 情况 | 结果 |
| --- | --- |
| 机器变忙或接口冷却 | 不启动新任务；运行中的不受影响；恢复后自动继续 |
| 没有任务在运行 | 至少启动1个，除非磁盘不足或接口冷却 |
| 想知道为什么没启动 | `queue status`的`capacity.reasons` |
| 接口的真实剩余额度 | 查不到；只按已发生的成功和失败推断 |
| 不写`auto` | 与以前相同，默认1个 |

契约：[T-038][h-038-auto-concurrency]。

## 结果

| 退出码 | `run` | `jobs` |
| --- | --- | --- |
| 0 | 成功 | 没有失败的任务 |
| 2 | 任务失败，见`reason` | 有任务失败，或被信号停止 |
| 1 | 参数或环境错误 | 同左，未启动任何任务 |

| 派工结果 | 字段或错误 |
| --- | --- |
| pi按`kind` | 形状保持原样；含`kind`、`effort` |
| pi按`node` | 再增加`node` |
| agent | 另含`agent`；命令没有`{effort}`时`effort:null` |
| `host`/`advisor` | `KIND_NOT_HEADLESS` |
| 明确写`cli: pi`但配置不是pi | `KIND_NOT_HEADLESS` |
| agent缺少任务模式 | `AGENT_MODE_UNSUPPORTED` |
| agent明确要求`bwrap` | `SANDBOX_UNSUPPORTED` |
| `PI_UNSUPPORTED` | pi的`--help`缺少必需参数或执行失败；不删安全参数，不启动进程（退出1） |
| 上述错误 | 都不启动进程 |

| `reason` | 含义 |
| --- | --- |
| `timeout` / `stopped` | 到时 / 被用户或`--max-time`停止 |
| `spawn_failed` / `exit_nonzero` | 命令无法启动 / 非零退出 |
| `prompt_unreadable` | 本轮读不到`promptFile` |
| `model_error` `wrong_model` `not_settled` `aborted` `malformed_output` | 仅pi：模型或会话未正常完成 |
| `empty_output` | pi或登记的agent退出0但回复只有空白；显式`-- COMMAND`不做此判断 |

| 结果字段 | 命令任务 | pi任务 |
| --- | --- | --- |
| `stdoutBytes` | 实际收到的stdout字节数 | 无 |
| `stdoutTruncated` | 是否超过4 MiB并被截断 | 无 |

命令任务（显式命令与agent命令）只保留最后4 MiB到结果与输出文件；完整原始输出只在日志文件里（若有）。

## 写任务说明

| 必写 | 原因 |
| --- | --- |
| 读哪些文件、做什么、完成标准、回复格式 | 子智能体看不到当前对话 |
| 只许改哪些文件（动手的活） | 工具本身不检查改动范围 |
| 现象，不写猜测 | 猜测容易被原样认同 |
| 合同写进提示词文件或放`.pm/`外 | `bwrap`沙箱会隐藏`.pm/`，智能体无法读取 |

| 运行与输出 | 做法 |
| --- | --- |
| `run`会阻塞至结束 | 长任务用`jobs`/`queue`，或宿主的后台运行 |
| `--out`、提示词文件、运行记录 | 放在`.pm/`和`--cwd`之外；`.pm/`不放派工产物 |
| 计划批次 | 用`apply --file -`从stdin传入；不在`.pm/`存批次文件 |

| 多个任务同时动手 | 做法 |
| --- | --- |
| 同一仓库 | 每个任务一个`git worktree`，文件不重叠 |
| 收活 | `git status` → 读diff → 跑测试 |

## 安全边界

| 内容 | pi + `bwrap` | pi + `none`、agent、自选命令 |
| --- | --- | --- |
| 主目录、SSH、GitHub凭据 | 隐藏 | 可见 |
| 环境变量 | 清空 | 继承 |
| `cwd`之外写入 | 不落宿主 | 当前用户能写的都能写 |
| 权限控制 | 本工具的工具集+挂载 | 对应命令/工具自己控制 |
| 网络 / 模型额度 | 可用 / 消耗 | 取决于命令 |

| 安全项 | 规则 |
| --- | --- |
| agent命令 | 会存入计划数据库并可能进入备份；不要写密钥 |
| 使用`{prompt}` | 任务说明出现在进程参数中；本机其它用户可能看到 |
| 不用占位符 | 可走stdin |
| 示例`my-agent` | 虚构工具；参数须查其自身文档 |
| `--repeat 0` | 持续消耗额度，直到手动停止 |
| 需要上限 | 加`--max-time` |

[h-026-headless-evolution]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/026-headless-evolution.md

[h-027-general-headless]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/027-general-headless.md

[h-062-any-agent]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/062-any-agent.md

[h-086-shared-run-control]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/086-shared-run-control.md

[h-087-cgroup-v2-pause]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/087-cgroup-v2-pause.md

[h-037-task-queue]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/037-task-queue.md

[h-070-queue-pause]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/070-queue-pause.md

[h-077-pause-more]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/077-pause-more.md

[h-038-auto-concurrency]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/038-auto-concurrency.md
