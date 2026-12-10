# T-086：共享运行控制器与 `run` / `jobs` 运行中暂停（C1）

来源：设计[079 §4](../designs/079-capability-completion.md#4-建议c统一运行控制但不承诺万能暂停)；`U-RUN-CONTROL-C1-SELECT-20261210`、`U-RUN-CONTROL-C1-SCOPE-20261210`（首期仅 C1，C2 `cgroup v2` 拆作二期）；计划项`E-RUN-CONTROL-C1`。**高风险（派工与运行控制）**。

```mermaid
flowchart LR
  C["control status / hold / resume --dir DIR"] -->|原子请求| D["控制目录 DIR<br/>control.json · lock · requests/ · responses/"]
  R["run / jobs --control-dir DIR"] <-->|串行处理 + 原子快照| D
  R -->|detached IPC 托管子进程| W["Worker 宿主子进程<br/>调用 runWorker + process-freeze.js"]
  W -.->|父运行器 SIGKILL / IPC disconnect| F["自动 SIGCONT 恢复冻结树<br/>（不强杀，直至自然结束或 timeout）"]
```

## 0. 不变的规则与 C1 边界

| 项 | 规则 |
| --- | --- |
| 不改旧行为 | 未传 `--control-dir` / `controlDir` 时，`run` 与 `jobs` 的参数、输出文件、stdout/stderr、退出码与 API 返回值**逐字节不变** |
| 不改 `queue` | `headless-queue.js` 现有行为、状态文件、控制命令（`queue hold/resume/status`）与结果形状不变 |
| 暂停保障级别（C1） | 复用[T-070](070-queue-pause.md)与[T-077](077-pause-more.md)的 Linux 进程树 + 同 session 冻结（3 秒完整冻结核验、失败回滚恢复）；既脱离后代又切换 session 的后台进程不冻结；不含 `cgroup v2`（留待二期 C2） |
| 跨平台边界 | 非 Linux 上对**运行中**任务返回 `CANNOT_PAUSE` 且任务继续运行；`jobs` 的**未启动**任务在所有平台均可 `hold`/`resume` |
| 不可逆副作用 | 冻结不能暂停远端事务或网络调用，也不保证恢复后只执行一次；绝不自动重试不幂等任务 |
| 权限与自由度 | 不新增权限，不改 `bwrap` 参数；继续允许用户自选任意命令、时限、并发、任务与循环 |

## 1. CLI 入口（`src/headless-cli.js`）

### 1.1 `run` 与 `jobs` 新增 opt-in 选项

| 命令 | 新增可选选项 | 规则 |
| --- | --- | --- |
| `run`（`pi` / `kind` / `node` / `-- COMMAND`） | `--control-dir DIR` | 相对当前目录解析；已存在的父目录经 `realpathSync` 规范化（兼容 macOS `/var -> /private/var` 等系统软链）；**控制目录本身及其内部所有文件/子目录不得为符号链接**；规范化后不得与 `--cwd`、`--out` 双向重叠或互相包含（`pathContains`） |
| `jobs` | `--control-dir DIR` | 同上；另不得与 `--out-dir` 或任何 job 的 `cwd` 双向重叠或互相包含 |
| 启动校验顺序 | 先于输出落盘 | 必须在 `jobs` 的 `mkdirSync(outDir)` 与 `run` 写 `--out` 之前完成 `--control-dir` 路径校验与排他持锁 |

| 控制目录状态 | 启动行为 |
| --- | --- |
| 目录不存在 | 父目录必须已存在（对父目录做 `realpathSync`），以 `0o700` 创建控制目录 |
| 目录已存在且为空 | 允许使用，重置权限为 `0o700` |
| 目录已存在、无活跃运行器锁且 `control.json` 结构合法（含已结束或前运行器已因 `SIGKILL` 失效残留 `state: "running"`） | 允许复用；生成全新 `runId` 与新 `controlVersion: 1`，清理旧 `requests/`、`responses/` |
| 目录存在符号链接或非本控制器异物文件 | 拒绝启动，报 `INVALID_ARGUMENT`，不修改现有文件 |
| 存在损坏或版本不支持的 `control.json` | 拒绝启动，报 `INVALID_STATE`，不修改现有文件 |
| 仍有活跃运行器持锁（`lock` 存在且记录的 `{pid, startTime}` 仍存活） | 拒绝启动，报 `BUSY`，不修改现有文件 |

### 1.2 新增 `control` 子命令与 `--help` 更新

```sh
node src/headless-cli.js control status --dir DIR
node src/headless-cli.js control hold   --dir DIR [--job NAME]
node src/headless-cli.js control resume --dir DIR [--job NAME]
```

| 校验顺序 | 规则与唯一错误码 |
| --- | --- |
| 1. CLI 参数 | 缺失 `--dir` 报 `INVALID_ARGUMENT`（`missingOptionMessage(["dir"])`）；未知选项/子命令复用[src/cli-errors.js](../../src/cli-errors.js)（顶层允许命令加入 `control`；`control` 未知子命令报 `unknown control command; allowed: status, hold, resume`） |
| 2. 目录与快照 | `--dir` 为符号链接或内部文件为符号链接 → `INVALID_ARGUMENT`；目录不存在或无 `control.json` → `NOT_FOUND`；`control.json` 损坏或契约不合法 → `INVALID_STATE` |
| 3. `--job`（仅 `hold`/`resume`） | 若传入 `--job` 但为空串或不符合 `NAME_PATTERN`（`/^[a-z0-9][a-z0-9-]{0,63}$/`） → `INVALID_ARGUMENT`；`mode === "jobs"` 省略 `--job` → `INVALID_ARGUMENT`（`missingOptionMessage(["job"])`）；`mode === "run"` 省略 `--job` 等价于 `"run"`；合法名但不在当前 `jobs[]` 中 → `NOT_FOUND` |
| 4. 运行器活跃度（仅 `hold`/`resume`） | `state !== "running"` 或运行器 `{pid, startTime}` 已退出/复用 → `INVALID_STATE` |

| 子命令 | 行为与退出码 |
| --- | --- |
| `control status` | 严格只读，绝不创建目录、写文件或改锁；成功输出单行 JSON，退出码 `0` |
| `control hold` / `resume` | 提交串行请求并等待结果（超时 10 秒，超时报 `BUSY`）；成功输出闭合结果 JSON，退出码 `0`；错误输出单行 JSON 到 `stderr`，退出码 `1` |
| `--help` 更新 | `usage` 更新为 `<run\|node-prompt\|jobs\|queue\|control>`；`run` 与 `jobs` 帮助行补充 `[--control-dir DIR]`；新增 `control` 帮助项；移除 `queue hold\|resume\|retry` 帮助行中的 `not run/jobs` 过时提示 |

## 2. 共享运行控制器与编程接口（`src/run-control.js`）

### 2.1 导出接口与既有模块选项扩展

| 模块与入口 | 闭合入参 / 选项扩展 | 说明 |
| --- | --- | --- |
| `src/run-control.js`: `runControlledWorker(task, workerOptions, controlOptions)` | `controlOptions` 闭合键：`{ controlDir, onPauseWarning?, now? }` | 在 `detached: true` + `ipc` 托管子进程中运行 `runWorker`，避免 `runWorker` 内部 `SIGINT`/`SIGTERM` 与控制器两次 Ctrl-C 冲突，同时为 `SIGKILL` 提供 IPC `disconnect` 监看恢复 |
| `src/run-control.js`: `createRunController(options)` | 闭合键：`{ controlDir, mode, jobNames, onPauseWarning?, now? }` | 由 `runControlledWorker` 与 `runJobs` 内部使用，统一管理锁、原子快照、串行请求循环与托管子进程登记 |
| `src/run-control.js`: `controlStatus(dir)` | 仅 `dir` 字符串 | 严格只读；若磁盘 `state === "running"` 但运行器进程 `{pid, startTime}` 已不存在或被其它进程复用，返回内存视图 `state: "interrupted"` 且将所有 `running` 项映射为 `state: "interrupted"`、`ok: false`、`reason: "interrupted"` 并省略 `pausedAt`（不写盘） |
| `src/run-control.js`: `holdControlledJob(dir, options?)` | `options` 可选纯对象，闭合键：`{ job?, timeoutMs? }` | `timeoutMs` 默认 `10000`（正安全整数，最大 `60000`） |
| `src/run-control.js`: `resumeControlledJob(dir, options?)` | 同上 | 同上 |
| `src/headless-jobs.js`: `runJobs(jobs, options, deps?)` | `RUN_OPTION_KEYS` 增选填 `controlDir`、`onPauseWarning` | 未传 `controlDir` 时完全走原路径，不启动控制器、不建控制目录；传入 `controlDir` 时复用 detached IPC worker 托管子进程与共享控制器 |
| `src/headless.js`: `runWorker` | 保持既有 `OPTION_KEYS` 不变 | 由 `run-control.js` 的 detached IPC 宿主子进程隔离调用（与 `headless-queue.js` 的 `runWorkerSubprocess` 同构） |

### 2.2 `control.json` 与 `control status` 闭合结构

```text
contract "pm.run-control" · version 1 · runId · controlVersion · mode · state
runner         pid · startTime
startedAt · updatedAt · finishedAt · round
warnings[]     string[]（无告警时为 []）
jobs[]         name · round · state · [pausedAt] · ok · reason · controlVersion
```

| 字段 | 精确值域与初值规则 |
| --- | --- |
| `runId` | 每次运行器启动生成的 32 位小写十六进制随机串；重启必换新值 |
| `controlVersion` | 初始 `1`，每次状态或控制变更单调加 `1` |
| `mode` | `"run"` \| `"jobs"` |
| `state` | 落盘态：运行中为 `"running"`，正常/信号/`max-time`/失败结束均为 `"finished"`；只读探测运行器死亡时返回 `"interrupted"` |
| `runner` | `{ pid: 正整数, startTime: Linux 数字串或非 Linux null }` |
| `startedAt` / `updatedAt` / `finishedAt` | ISO UTC 字符串；运行中 `finishedAt: null`，结束时写 ISO UTC |
| `round` | `mode === "run"` 固定为 `1`；`mode === "jobs"` 从 `1` 起表示当前轮次 |
| `jobs[].state` | 落盘枚举：`"waiting"` \| `"held"` \| `"running"` \| `"done"` \| `"failed"` \| `"stopped"`；只读 `controlStatus` 探测死亡时运行中项映射为 `"interrupted"` |
| `jobs[].pausedAt` | **仅当** `state === "running"` 且已获得可核验冻结句柄时存在（ISO UTC 字符串）；其余情形省略该键 |
| `jobs[].ok` / `jobs[].reason` | `waiting`/`held`/`running` 时均为 `null`；`done` 为 `true`/`null`；`failed` 为 `false`/对应 worker `reason`；`stopped` 为 `false`/`"stopped"`（未启动被中止亦为 `false`/`"stopped"`）；只读死亡映射为 `false`/`"interrupted"` |
| `jobs[].controlVersion` | 该任务最近一次状态或控制变更时的顶层 `controlVersion` |

### 2.3 `control hold` / `resume` 闭合返回结构

```text
contract "pm.run-control-result" · version 1 · action · runId · controlVersion
job            name · round · state · [pausedAt] · ok · reason · controlVersion
warnings[]     string[]
```

其中 `action` 为 `"hold"` 或 `"resume"`，`job` 与 `control.json` 中对应项字段完全一致。

### 2.4 请求序列化、原子落盘与竞态处理

| 项 | 规则 |
| --- | --- |
| 原子写入 | `control.json`、请求文件、响应文件均经同目录临时文件 `fsync` + `rename` 原子发布（`0o600`） |
| 抢占与串行 | 运行器按创建时间顺序将待处理请求原子改名为 `.processing` 后单通道串行执行，防止半截读与重复处理 |
| 过期请求拦截 | 请求 `runId` ≠ 当前运行器 `runId` → 立即回写错误 `STALE_CONTROL`，绝不作用到重启后的新进程 |
| 正常退出排空 | 运行器在释放 `lock` 退出前排空剩余未处理请求并回写 `INVALID_STATE` |
| 客户端退出探测 | 客户端轮询响应期间每次检查运行器 `{pid, startTime}`；若运行器已退出或进程身份变化，立即清理自身未处理请求文件并报 `INVALID_STATE`（不等满 10 秒） |
| 快照写入失败回滚 | `pause()`/`resume()` 成功后若 `control.json` 原子写入失败，立即执行反向恢复/回滚；回滚**成功**时固定报 `CANNOT_PAUSE`；若回滚亦失败，尽力写入 `warnings[]` 并报 `CANNOT_PAUSE`（若磁盘仍不可写则保留内存态告警并经 `onPauseWarning`/`stderr` 与错误响应上报，绝不伪报成功）。其中 `resume()` 后写盘失败再回滚 `pause()` 失败属于“进程已恢复运行但磁盘残留旧 `pausedAt` 失步”告警，不误记为冻结未恢复句柄 |

## 3. 状态机、并发、轮次、超时与信号规则

### 3.1 `hold` / `resume` 状态迁移（单一闭合错误码）

| 当前任务状态 | `hold` | `resume` |
| --- | --- | --- |
| `waiting`（仅 `jobs` 未启动） | 转为 `held`，`controlVersion + 1`（**全平台支持**） | `INVALID_STATE` |
| `held` | `INVALID_STATE` | 转为 `waiting` 并唤醒调度，`controlVersion + 1` |
| `running`（无 `pausedAt`） | Linux：IPC 调托管子进程 `pause`（3 秒冻结核验）；成功加 `pausedAt`、`controlVersion + 1`；失败/结束竞争/非 Linux：回滚恢复，报 `CANNOT_PAUSE`（回滚亦失败见 §3.3） | 若存在“冻结失败且回滚恢复失败”残留的未恢复句柄，允许 `control resume` 重试清理该句柄（不改 `pausedAt` 与 `timeoutSeconds`，全部恢复后清除句柄与对应告警、`controlVersion + 1`）；其余无 `pausedAt` 情形报 `INVALID_STATE` |
| `running`（有 `pausedAt`） | `INVALID_STATE` | IPC 调托管子进程 `resume`；成功去掉 `pausedAt`、续计剩余 `timeoutSeconds`、`controlVersion + 1`；部分失败见 §3.3 |
| `done` / `failed` / `stopped` | `INVALID_STATE` | `INVALID_STATE` |
| 运行器已结束或进程已失效 | `INVALID_STATE` | `INVALID_STATE` |

### 3.2 `jobs` 并发、多轮、`--interval`、`--stop-on-fail` 与超时

| 情形 | 规则 |
| --- | --- |
| 并发槽占用 | 已暂停的 `running` 任务**继续占用** `concurrency` 槽位，不释放槽位启动新任务 |
| `held` 任务与并发 | `held` 任务未启动，不占并发槽，不阻塞同轮其它 `waiting` 任务启动 |
| 本轮推进 | 本轮仍有 `held` 任务时，等待其 `resume` 并执行完，或等待停止信号 / `--max-time` / `--stop-on-fail` 后再结束本轮；不得静默跳过 `held` 任务进入下一轮 |
| 轮间 `--interval` 等待 | 控制请求轮询与轮间 `sleep` 解耦（继续响应 `control status/hold/resume`，不超时）；轮间 `jobs[]` 保持上轮终态（故轮间 `hold`/`resume` 报 `INVALID_STATE`）；进入第 `r` 轮时原子重置 `round: r` 与全部项为 `state: "waiting", ok: null, reason: null` |
| `--stop-on-fail` | 触发 `abortRunning = false` 后：本轮未启动的 `waiting`/`held` 任务标为 `state: "stopped", ok: false, reason: "stopped"`（**不写 `results.jsonl`**，与原 `runJobs` 未启动任务行为一致）；若存在已暂停任务，向 `stderr` 提示一次已暂停任务名并继续接受 `control resume`（或第 2 次信号强杀） |
| `timeoutSeconds` | 复用[src/headless.js](../../src/headless.js)的 `disarmTimeout`/`armTimeout`：暂停期间不消耗任务 `timeoutSeconds`，恢复后使用剩余时限；`durationMs` 仍记总经过时间 |
| `jobs --max-time` | 仍按总墙上时间计时；到期时恢复并终止全部运行中与已暂停任务，将未启动的 `waiting` 与 `held` 任务均标为 `state: "stopped", ok: false, reason: "stopped"`（不写 `results.jsonl`），`stoppedBy: "max-time"` |
| 暂停期间进程消失 | 托管子进程上报退出后，照常记录结束结果并移除 `pausedAt` |

### 3.3 两次 Ctrl-C、`SIGKILL` 兜底与恢复失败诊断

| 情形 | 精确语义与退出码 |
| --- | --- |
| 第 1 次 `SIGINT`/`SIGTERM`（**存在**已暂停任务） | 停止启动新任务与新轮次；**不强杀**已暂停任务，亦放任同轮未暂停的运行中任务自然完成；未启动的 `waiting`/`held` 标为 `stopped`（不写 `results.jsonl`）；向 `stderr` 提示一次已暂停任务名与“请 `control resume` 或再按一次 Ctrl-C 终止”；继续响应 `control status` 与 `control resume` |
| 第 1 次信号后用户 `control resume` 且任务完成 | `run`：单任务自然完成且 `ok: true` 时正常写 `--out` 并以退出码 `0` 退出；`jobs`：所有活跃任务结束后以 `stoppedBy: "signal"` 结束并按既有 `headless-cli.js` 规则返回退出码 `2` |
| 第 1 次 `SIGINT`/`SIGTERM`（**无**已暂停任务，含仅有 `held` 任务） | 立即中止运行中任务、将未启动 `waiting`/`held` 标为 `stopped`，`run` 退出码 `2`、`jobs`（`stoppedBy: "signal"`）退出码 `2` |
| 第 2 次 `SIGINT`/`SIGTERM` | 立即经托管子进程恢复并终止全部运行/暂停任务（含同 session 后代，`SIGTERM -> SIGKILL`），不留冻结进程；被终止任务落盘为 `state: "stopped", ok: false, reason: "stopped"`；`run` 与 `jobs` 退出码均为 `2` |
| 运行器被 `SIGKILL` | detached IPC 托管子进程收到 `disconnect` 后，经 `serializeControl` 串行等待任何进行中的 `freezeProcessTree` 结束并立即对已冻结树发送 `SIGCONT`，**仅恢复不强杀**，令任务自然完成或由自身 `timeoutSeconds` 结束（与 `headless-queue.js` 行为一致，绝不遗留永久 `T` 态进程）；`control status` 核对运行器 `{pid, startTime}` 失效后返回 `state: "interrupted"`（无 `pausedAt`） |
| 恢复部分失败（已有 `pausedAt`） | 固定返回错误码 **`CANNOT_PAUSE`**；`src/process-freeze.js` 在错误对象上附加 `unresumed: [{ pid, startTime }]`；控制器保留未恢复句柄与现有 `pausedAt`（不清除）、`controlVersion + 1`、向 `warnings[]` 追加含未恢复 PID/`startTime` 的告警并**允许重试 `control resume`**，绝不伪报全部恢复 |
| 冻结失败且回滚恢复失败（原无 `pausedAt`） | 固定返回错误码 **`CANNOT_PAUSE`**；**不得写入 `pausedAt`**（未获可核验完整冻结不得显示暂停）；worker 与控制器独立保留未恢复回滚句柄、`controlVersion + 1`、向 `warnings[]` 追加含未恢复 PID/`startTime` 的告警，并允许在无 `pausedAt` 时通过 `control resume` 重试恢复（见 §3.1），绝不伪报已回滚 |

## 4. 文档更新范围（随实现阶段一并完成）

| 文件 | 更新内容 |
| --- | --- |
| [docs/headless.md](../headless.md) | 补充 `run`/`jobs --control-dir`、`control status/hold/resume` 用法、闭合输出与限制（脱离 session 后台进程不冻结、非 Linux 限制、不可逆副作用、`SIGKILL` 后恢复语义） |
| [README.md](../../README.md)、[SKILL.md](../../SKILL.md)、[docs/testing.md](../testing.md) | 更新 `run`/`jobs` 运行中暂停为“Linux 支持（须传 `--control-dir`），非 Linux 仅支持 `jobs` 未启动任务保持”；保留 `cgroup v2` 与非 Linux 运行中暂停限制 |
| [docs/designs/079-capability-completion.md](../designs/079-capability-completion.md) | C1 验收交付后同步 §1 与 §8 状态（保持 C2/C3 未实施） |

## 5. 分工与验收清单（高风险）

| 角色 | 允许修改文件 | 模型与隔离规则（按 `revision 7` 与 [AGENTS.md](../../AGENTS.md)） |
| --- | --- | --- |
| 实现（`E-RUN-CONTROL-C1-IMPL`） | `src/run-control.js`、`src/process-freeze.js`（仅增强恢复/回滚失败诊断，不改 `queue` 正常路径与错误码）、`src/headless.js`、`src/headless-jobs.js`、`src/headless-cli.js`、`test/run-control.test.js`、§4 所列文档，以及仅修改 `test/pause-more.test.js` 与 `test/pause-more-acceptance.test.js` 中与新 `--help` 文案直接冲突的断言（不改 `src/headless-queue.js` 既有契约） | `write` 对应 `Claude Sonnet 5.5 (High)`（`via: host`；`antigravity-cli` 下优先经用户开启的 `/teamwork` 派独立 worktree worker，或由用户切模型）；失败测试先行 |
| 独立验收测试（`E-RUN-CONTROL-C1-TEST`） | 仅 `test/run-control-acceptance.test.js` | 独立新上下文（`Gemini 4 Neon High`），只看本契约与公开 CLI，使用模拟命令/模拟 pi 与合成临时目录，不调用真实模型；失败时须清理全部子进程 |
| 推送前审查 | 只读 | 独立新上下文（`Gemini 4 Neon xhigh`），最多 3 轮（中/高级 bug 修复后必审）；精准 Node `22.13.0` 与 `26.13.1` 跑**全量测试** |

### 必测验收项

| 组 | 场景 |
| --- | --- |
| `run` 生命周期 | `run --control-dir` 暂停/恢复、重复 hold/resume 报 `INVALID_STATE`、暂停排除 `timeoutSeconds`、超时后终止含同 session 后代、两次 Ctrl-C（含第 1 次后 `resume` 成功退 0 与第 2 次终止退 2）、运行器 `SIGKILL`（含冻结进行中窗口）后托管子进程恢复不留冻结进程、暂停中进程自然结束 |
| 暂停范围与并发隔离 | 独立进程组后代与脱离父进程但同 session 子进程均冻结；脱离 session 后台守护进程不冻结；`jobs` 暂停单个任务不影响其它并发任务；3 秒冻结失败回滚恢复、报 `CANNOT_PAUSE` 且任务照常运行 |
| `jobs` 生命周期 | 未启动任务 `hold`/`resume`（不阻塞其它并发槽）、运行中暂停仍占并发槽、多轮循环遇 `held` 不静默跳过、轮间 `--interval` 仍响应控制且不误改终态、`--stop-on-fail` 遇暂停任务继续响应 `resume` 且未启动标 `stopped` 不写 `results.jsonl`、`--max-time` 到期清理冻结与未启动 `waiting`/`held` 任务、缺 `--job`/非法 `--job` 精确报错 |
| 安全、身份与异常恢复 | 符号链接目标/内部文件与目录重叠/异物目录拒绝、校验持锁早于 `outDir` 创建、双运行器锁冲突报 `BUSY`、前运行器 `SIGKILL` 后重启复用换新 `runId`、旧 `runId` 请求报 `STALE_CONTROL`、PID 复用（同 PID 不同 `startTime`）准确识别为 `interrupted`、恢复部分失败保留原 `pausedAt`/`warnings[]` 报 `CANNOT_PAUSE` 且可重试、冻结失败且回滚失败不写 `pausedAt` 但独立保留未恢复句柄/`warnings[]` 报 `CANNOT_PAUSE` 且可经 `control resume` 重试清理、非 Linux 运行中暂停报 `CANNOT_PAUSE` 且未启动任务可 `hold` |
| 零回归 | 未传 `--control-dir` 时 `run`/`jobs` 行为与输出逐字节不变；`queue`、`pause-more`、`cli-errors` 与双版本精确 Node **全量测试**无退化 |
