# 无头子智能体

```mermaid
flowchart LR
  U[用户] --> R["run：一个任务"]
  U --> J["jobs：多任务 / 循环"]
  J --> R
  R -->|pi预设| P["pi（默认bwrap沙箱）"]
  R -->|"-- 自选命令"| C["任意CLI / 脚本"]
  P --> O[输出文件 + JSON结果]
  C --> O
```

接口契约：[T-026](tasks/026-headless-evolution.md)、[T-027](tasks/027-general-headless.md)。派工思路参考[nagi-studio/skills team](https://github.com/nagi-studio/skills/tree/main/skills/rookie/team)（MIT）。

## 选哪种

| | pi预设 | 自选命令 |
| --- | --- | --- |
| 写法 | `--model P/ID [--effort E]`，或`--kind K --project ROOT` | `-- COMMAND ARGS...` |
| 能用的CLI | pi | 任意 |
| 权限 | `read-only`：只读工具+只读挂载；`write`：可改`--cwd` | 由命令自己的参数决定 |
| 沙箱 | `--sandbox bwrap`（默认，仅Linux）或`none` | 无，使用当前用户权限 |
| 任务说明 | `--prompt-file`必填 | 可选：`{prompt}`占位，否则经stdin |
| 成功条件 | 退出0 ∧ 会话结束 ∧ 正常停止 ∧ 实际模型=请求模型 ∧ 有回复 | 退出0 |

## `run`：一个任务

```sh
H=/绝对路径/pm-skill/src/headless-cli.js

# pi，只读；显式模型与强度
node $H run --cwd /repo --out /tmp/a.md --prompt-file task.txt \
  --model openai-codex/gpt-5.6-sol --effort high --mode read-only

# 按已确认的任务类型解析（只接受via: pi）
node $H run --cwd /repo --out /tmp/kind.md --prompt-file task.txt \
  --kind write --project /project --mode write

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
| `--sandbox` | `bwrap` / `none`，仅pi | `bwrap` |
| `--effort` | `low` / `medium` / `high` / `xhigh` / `max`；仅显式`--model` | 省略 |
| `--kind` + `--project` | 代替`--model`；任务类型由派工者明确填写 | 省略 |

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
   "cli": "pi", "kind": "write", "project": "/project", "mode": "write"},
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

没有提前停止时的总时间（`N`任务数，`C`并发，`R`轮数，`I`间隔，`t̄`平均用时）：

$$T \approx R \cdot \lceil N / C \rceil \cdot \bar t + (R-1) \cdot I$$

```
/tmp/run1/
├── results.jsonl              每个任务一行
└── round-1/
    ├── review.txt             输出
    └── review.stderr.txt      有错误输出时才有
```

`promptFile`每轮重新读取：循环运行中改文件，下一轮生效。含`kind`的整份任务文件会在第一个进程启动前解析一次；全部成功才启动，以后各轮不重解析。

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
```

```sh
node $H queue start  --dir /tmp/q1 --file jobs.json --concurrency 2     # 一直运行，Ctrl-C停止
node $H queue add    --dir /tmp/q1 --file more.json                     # 另一个终端
node $H queue status --dir /tmp/q1
node $H queue decide --dir /tmp/q1 --job urgent --action after
```

任务的写法同`jobs`，另可加`"writes": ["src/a.js", "docs"]`（相对`cwd`；`[]`表示不写）。`kind`任务在加入时解析，队列只保存得到的`model`与`effort`；以后修改运行配置不影响已加入任务。

| 没写`writes` | 按什么算 |
| --- | --- |
| pi `read-only` | 不写 |
| 其它 | 整个`cwd`，所以同目录的任务都算冲突 |

只比较声明的写入位置：不检查读，也不阻止任务写别处。

| 命令 | 作用 |
| --- | --- |
| `hold` / `resume` | 保持/恢复还没启动的任务 |
| `retry` | 重新排队`failed`或`interrupted`的任务 |
| `start --exit-when-idle` | 没有可运行的任务就退出：0成功，2有失败，3还有等你处理的 |

| 情况 | 结果 |
| --- | --- |
| 对运行中的任务用`hold`或`first` | `CANNOT_PAUSE`：没有安全暂停能力，不会用终止冒充暂停 |
| 第一次Ctrl-C | 不再启动新任务，等运行中的结束 |
| 第二次Ctrl-C | 终止运行中的任务，记为`failed` |
| 队列程序被强杀或结果没能保存 | 下次启动时相关任务记为`interrupted`，不自动重跑；原进程可能还在，先检查 |

输出在`DIR/out/`，状态在`DIR/state.json`。契约：[T-037](tasks/037-task-queue.md)。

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

契约：[T-038](tasks/038-auto-concurrency.md)。

## 结果

| 退出码 | `run` | `jobs` |
| --- | --- | --- |
| 0 | 成功 | 没有失败的任务 |
| 2 | 任务失败，见`reason` | 有任务失败，或被信号停止 |
| 1 | 参数或环境错误 | 同左，未启动任何任务 |

按`kind`派工时，`run`与`jobs`结果另含`kind`和`effort`；其它用法的结果形状不变。`via`不是`pi`时报`KIND_NOT_HEADLESS`，不启动进程，也不自动调用顾问。

| `reason` | 含义 |
| --- | --- |
| `timeout` / `stopped` | 到时 / 被用户或`--max-time`停止 |
| `spawn_failed` / `exit_nonzero` | 命令无法启动 / 非零退出 |
| `prompt_unreadable` | 本轮读不到`promptFile` |
| `model_error` `wrong_model` `not_settled` `aborted` `empty_output` `malformed_output` | 仅pi：模型或会话未正常完成 |

## 写任务说明

| 必写 | 原因 |
| --- | --- |
| 读哪些文件、做什么、完成标准、回复格式 | 子智能体看不到当前对话 |
| 只许改哪些文件（动手的活） | 工具本身不检查改动范围 |
| 现象，不写猜测 | 猜测容易被原样认同 |

| 多个任务同时动手 | 做法 |
| --- | --- |
| 同一仓库 | 每个任务一个`git worktree`，文件不重叠 |
| 收活 | `git status` → 读diff → 跑测试 |

## 安全边界

| 内容 | pi + `bwrap` | pi + `none`、自选命令 |
| --- | --- | --- |
| 主目录、SSH、GitHub凭据 | 隐藏 | 可见 |
| 环境变量 | 清空 | 继承 |
| `--cwd`之外写入 | 不落宿主 | 当前用户能写的都能写 |
| pi登录凭据 | 可读 | 可读 |
| 网络 | 可用 | 可用 |
| 模型额度 | 消耗 | 消耗（取决于命令） |

`--repeat 0`会持续消耗额度，直到手动停止；需要上限时加`--max-time`。
