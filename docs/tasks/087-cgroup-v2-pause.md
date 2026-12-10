# T-087：Linux `cgroup v2` 进程容器强化暂停（C2）

来源：设计[079 §4.2](../designs/079-capability-completion.md#42-按平台与能力分级)；`U-RUN-CONTROL-C2-SCOPE-20261210`（`run --control-dir`、`jobs --control-dir` 与 `queue start` 统一支持 opt-in `--cgroup-root DIR`，严格模式缺委派拒绝不降级、不自动提权）；计划项 `E-RUN-CONTROL-C2`。**高风险（派工与运行控制）**。

```mermaid
flowchart LR
  CLI["run/jobs --control-dir --cgroup-root R<br/>queue start --dir --cgroup-root R"] --> CHK["启动前严格校验 assertCgroupRoot<br/>Linux + cgroup2fs + mountRoot + 无软链 + 活体迁入/冻融探测"]
  CHK -->|失败| ERR["拒绝启动 CGROUP_UNAVAILABLE / INVALID_ARGUMENT<br/>不建输出目录 · 不静默降级 · 不自动提权"]
  CHK -->|通过| HW["Hosted Worker（留在任务子组外）"]
  HW -->|创建 R/pm-task-* + 迁入 gate shim| CG["Task Cgroup（任务代码启动前已纳入）"]
  CG --> CHILD["任务进程 + 后代 + setsid 脱离 session 后台进程"]
  HW <-->|cgroup.freeze · cgroup.events · cgroup.kill| CG
  HW -.->|父运行器 SIGKILL / IPC disconnect| THAW["串行排空后重试写 cgroup.freeze=0 解冻<br/>（不强杀；永久失权时显式告警不吞错）"]
```

## 0. 不变的规则与 C2 边界

| 项 | 规则 |
| --- | --- |
| 不改默认行为 | 未传 `--cgroup-root` / `cgroupRoot`（或显式传 `null`）时，`run`、`jobs`、`queue` 与 `runWorker` 的参数、状态文件、输出、stdout/stderr、退出码与冻结路径（C1/T-070/T-077 `process-freeze.js`）**逐字节不变** |
| 闭合快照不破版 | `pm.run-control`（v1）、`pm.run-control-result`（v1）、`pm.task-queue`（v1）与 `results.jsonl` 的闭合 JSON 键集合保持不变，不注入未声明字段 |
| 严格模式零降级 | 显式传入 `--cgroup-root` / `cgroupRoot` 时为**严格模式**：缺 Linux、缺 `cgroup2fs`、缺委派权限、`threaded`/`domain invalid` 子树或启动前迁入失败均直接报错（`CGROUP_UNAVAILABLE`），**绝不静默降级**为 `process-freeze.js` 进程树/session 冻结 |
| 绝不自动提权 | 绝不调用 `sudo`、`pkexec`、`systemd-run` 或任何提权/外部守护工具；仅使用用户已委派的 `cgroup v2` 目录 |
| 容器与信号边界 | 解决“脱离父进程且 `setsid()` 切换 session 的同 UID 后台子进程”跟踪与冻结问题；但 `cgroup v2` **不是**针对同 UID 恶意进程的完整安全沙箱（若任务进程对父 cgroup 有写权限可自行迁出，或可将工作交由外部网络/远程服务）；冻结不能暂停远端事务，绝不自动重试不幂等任务。前置优雅 `SIGTERM` 及缺少 `cgroup.kill` 时的用户态回退 `SIGKILL` 虽逐 PID 核对进程身份与实时 cgroup 归属，但纯 JS 检查仍存在极短 TOCTOU 窗口，不等价于内核原子级 `cgroup.kill`（Linux ≥ 5.14）；运行期间若外部永久撤销 `cgroup.freeze` 写权限，非特权托管进程无法保证必然解冻 |
| 控制器与监看隔离 | 主运行器、托管 IPC 子进程（`HOSTED_WORKER_SOURCE` / `WORKER_SOURCE`）与队列监看**始终留在任务专属子组之外**，绝不把自己迁入任务子组 |

## 1. CLI 入口与校验顺序（`src/headless-cli.js`）

### 1.1 新增 opt-in 选项与 `--help` 更新

| 命令 | 新增可选选项 | 规则 |
| --- | --- | --- |
| `run`（`pi` / `kind` / `node` / `-- COMMAND`） | `--cgroup-root DIR` | 必须同时传入 `--control-dir DIR`；省略 `--control-dir` 时报 `INVALID_ARGUMENT`（消息 `"--cgroup-root requires --control-dir"`） |
| `jobs` | `--cgroup-root DIR` | 同上；省略 `--control-dir` 时报 `INVALID_ARGUMENT`（消息 `"--cgroup-root requires --control-dir"`） |
| `queue start` | `--cgroup-root DIR` | 直接配合 `--dir DIR` 使用，无需 `--control-dir` |
| `--help` 更新 | 追加 `[--cgroup-root DIR]` | `run` 四条、`jobs` 一条在 `[--control-dir DIR]` 后追加 `[--cgroup-root DIR]`；`queue start` 追加 `[--cgroup-root DIR]`；不向 `run`/`jobs` 帮助行引入 `hold`/`resume`/`pause` 字样以保持现有验收测试兼容 |

### 1.2 启动校验顺序与唯一错误码

所有 `--cgroup-root` 校验必须在 `mkdirSync(outDir)`、`--out` 写入、`createRunController` 建锁/建目录以及 `initializeQueue` 建队列目录 / 认领队列锁**之前**完成：

| 顺序 | 检查项 | 唯一错误码 |
| ---: | --- | --- |
| 1 | CLI 参数语法：`--cgroup-root` 为空串、仅空白或含 NUL（`\0`）；或 `run`/`jobs` 传 `--cgroup-root` 但未传 `--control-dir` | `INVALID_ARGUMENT` |
| 2 | 平台检查：`process.platform !== "linux"` | `CGROUP_UNAVAILABLE` |
| 3 | 路径、符号链接与目录重叠：相对当前目录解析；检查 `--cgroup-root` 自身是否为符号链接；不得与 `--cwd`、`--out`、`--out-dir`、`--control-dir`、`queue --dir`、本次输入任务及**已有队列状态中全部未移除任务的 `cwd`**双向重叠（`pathContains`） | `INVALID_ARGUMENT` |
| 4 | `cgroup2fs` 挂载与坐标核验：读取 `/proc/self/mountinfo` 定位所有 `fstype === "cgroup2"` 挂载项，同时记录并还原八进制转义（如 `\040`）后的**字段 4（`mountRoot`，如 `/` 或 `/delegated`）**与**字段 5（`mountPoint`，如 `/sys/fs/cgroup` 或 `/mnt/cg`）**；按最长前缀匹配包含规范化目标路径的 `cgroup2` 挂载项，要求目标严格位于挂载点子树内（禁止直接传裸挂载点本身，且 `mountPoint` 内每一级路径段均不得为符号链接）。将任意位于 `mountPoint` 下的 cgroup 目录 `D` 映射为统一层级坐标：`cgroupCoord(D) = posixJoin(mountRoot, relative(mountPoint, D))`（与 `/proc/<pid>/cgroup` `0::<rel>` 在同 cgroup namespace 下直接可比；跨 cgroup namespace 坐标不可映射时在步骤 5 活体探测中直接拒绝） | 符号链接 → `INVALID_ARGUMENT`；目录不存在、不在 `cgroup2` 挂载点下或为裸挂载点 → `CGROUP_UNAVAILABLE` |
| 5 | 控制文件、`cgroup.type` 与活体迁入/冻融探测：确认 `cgroupRoot` 为普通目录且存在 `cgroup.procs` 与 `cgroup.controllers`；在 `cgroupRoot` 下以 `0o700` 创建唯一临时探测子组 `.pm-probe-<pid>-<uuid>`：<br>① 确认 `probeDir/cgroup.freeze`、`probeDir/cgroup.events`（含 `populated ` 与 `frozen ` 行）、`probeDir/cgroup.procs` 为常规文件且 `cgroup.freeze`/`cgroup.procs` 可写；若 `probeDir/cgroup.type` 存在，其值必须为 `"domain"`（拒绝 `"threaded"`、`"domain invalid"`、`"domain threaded"`）；<br>② 若非 root（`geteuid() !== 0`），按 Linux 内核 `cgroup_procs_write_permission` 规则读取 `/proc/self/cgroup`（`0::<selfRel>`）计算自身坐标与 `probeCoord = cgroupCoord(probeDir)` 的最近公共祖先 `lcaCoord`；若 `lcaCoord` 位于当前 `mountRoot` 可见子树内，则校验 `lcaDir/cgroup.procs` 与 `probeDir/cgroup.procs` 可写（**不要求**源组 `selfCgroup/cgroup.procs` 可写）；若 `lcaCoord` 位于 `mountRoot` 之外或跨 namespace 不可映射，交由下文活体迁入直接由内核仲裁；<br>③ **活体探测进程核验**：启动极简无任务代码探针子进程（仅空闲等待，不执行业务命令），向 `probeDir/cgroup.procs` 写入探针 PID → 回读 `/proc/<probePid>/cgroup` 确认其 `0::<rel>` 精确等于 `probeCoord` → 写 `probeDir/cgroup.freeze = "1"` 并核验 `cgroup.events` 达 `frozen 1` → 写 `"0"` 并核验达 `frozen 0` → 终止探针进程并等待 `populated 0`；<br>④ 无论成功或失败，`finally` 必先解冻并终止探针子进程，再执行 `rmdirSync(probeDir)` 不留残留 | `CGROUP_UNAVAILABLE` |

> 说明：步骤 3 与步骤 4 明确划分两类错误——符号链接或目录双向重叠属于非法路径参数（`INVALID_ARGUMENT`）；不存在、非 `cgroup2`、裸挂载点、`domain invalid`/`threaded`、无委派/LCA 写权限或内核拒绝活体迁入/冻融均属于环境不满足严格 cgroup v2 能力（`CGROUP_UNAVAILABLE`）。

## 2. 共享模块与编程接口

### 2.1 新增核心模块：`src/cgroup-freeze.js`

全部导出函数接收闭合选项对象，不接受未声明键或访问器属性；单元测试可通过显式闭合 `deps` 注入受控文件系统/时钟/探针（CLI 入口绝不注入测试 `deps`，始终走真实内核 `/proc` 与 `cgroup2fs`）：

| 导出函数 | 入参与闭合键 | 返回值 / 行为 |
| --- | --- | --- |
| `assertCgroupRoot(cgroupRoot, forbiddenPaths = [], deps?)` | `cgroupRoot`: string；`forbiddenPaths`: string[]；`deps?`: `{ platform?, geteuid?, mountinfoPath?, selfCgroupPath?, fs?, spawnProbe?, timeoutMs?, pollMs? }` | 执行 §1.2 步骤 1–5（含活体迁入与冻融探测，同步或异步？**改为 `async`**：活体探针需等待冻结/解冻事件，统一返回 `Promise<{ rootDir, mountPoint, mountRoot, rootCoord, selfCoord }>`） |
| `createTaskCgroup(cgroupRootInfo, label, deps?)` | `cgroupRootInfo`: `assertCgroupRoot` 返回对象；`label`: 安全任务标识 | 在 `rootDir` 下以 `0o700` 创建唯一目录 `pm-task-<safeLabel>-<16hex>`，确认 `cgroup.freeze`/`cgroup.events`/`cgroup.procs` 存在、`cgroup.type`（若存在）为 `"domain"` 并探测 `cgroup.kill` 可用性；返回 `{ kind: "cgroup", dir, rootDir, mountPoint, mountRoot, coord, label, hasKill }` |
| `enrollProcessInCgroup(handle, pid, deps?)` | `handle`: 任务 cgroup 句柄；`pid`: 正安全整数 | 向 `handle.dir/cgroup.procs` 写入 `${pid}\n`；随后回读 `/proc/${pid}/cgroup` 核对 `0::<rel>` 精确等于 `handle.coord`（兼容非 `/` 的 `mountRoot` bind mount）；失败抛 `CGROUP_UNAVAILABLE` |
| `freezeTaskCgroup(handle, options?)` | `options?` 闭合键：`{ timeoutMs?, pollMs?, deps? }`（默认 `timeoutMs: 3000`, `pollMs: 10`） | 核对 `populated 1` → 写 `cgroup.freeze = "1"` → 轮询 `cgroup.events` 至 `frozen 1` 且 `cgroup.freeze` 为 `"1"`；详见 §4.1 |
| `unfreezeTaskCgroup(handle, options?)` | `options?` 闭合键：`{ timeoutMs?, pollMs?, deps? }`（默认 `timeoutMs: 3000`, `pollMs: 10`） | 写 `cgroup.freeze = "0"` → 轮询 `cgroup.events` 至 `frozen 0`；详见 §4.2 |
| `terminateTaskCgroup(handle, options?)` | `options?` 闭合键：`{ killGraceMs?, pollMs?, deps? }`（默认 `killGraceMs: 5000`, `pollMs: 10`） | 先解冻 → 身份+归属复核的递归 `SIGTERM` → 等待 `killGraceMs` → 内核原子 `cgroup.kill = "1"`（无 `cgroup.kill` 时回退带身份+归属复核的递归 `SIGKILL`）；详见 §4.3 |
| `removeTaskCgroup(handle, options?)` | `options?` 闭合键：`{ timeoutMs?, pollMs?, deps? }`（默认 `timeoutMs: 2000`, `pollMs: 10`） | 等待 `populated 0` 后自底向上删除 `handle.dir` 内空子 cgroup 与 `handle.dir` 本体，绝不触碰 `rootDir` 与符号链接；返回 `{ removed: boolean, reason: string \| null }` |

### 2.2 既有模块闭合选项扩展

| 模块与入口 | 新增可选闭合键 | 规则 |
| --- | --- | --- |
| `src/headless.js`: `runWorker(task, options)` | `OPTION_KEYS` 增 `"cgroupRoot"`（`string \| null`）与内部回调 `"onCgroup"`（`(handle \| null) => void`，可选） | `null`/省略走原路径；非空字符串时先经 `await assertCgroupRoot` 校验，按 §3 启动前迁入协议运行任务，并经 `onCgroup` 向外层托管/运行器通报已创建的 `taskCgroup` 句柄供极端超时兜底；将 `pause`/`resume`/`stop`/`finally` 全部绑定到任务 cgroup |
| `src/run-control.js`: `runControlledWorker(task, workerOptions, controlOptions)` | `CONTROL_OPTION_KEYS` 增 `"cgroupRoot"`（`string \| null`） | 先执行 `await assertCgroupRoot(cgroupRoot, [task.cwd, controlDir])`，早于 `createRunController` 与子进程启动；经 stdin payload 透传给 `HOSTED_WORKER_SOURCE` 内的 `runWorker`（托管子进程留在任务子组外），并通过 IPC 接收 `cgroup-created` 句柄供外层 watchdog 兜底 |
| `src/headless-jobs.js`: `runJobs(jobs, options, deps?)` | `RUN_OPTION_KEYS` 增 `"cgroupRoot"`（`string \| null`） | `cgroupRoot !== null && controlDir === null` 报 `INVALID_ARGUMENT`（消息 `"cgroupRoot requires controlDir"`）；先执行 `await assertCgroupRoot(cgroupRoot, [outDir, controlDir, ...jobs.map(j => j.cwd)])`，早于 `createRunController` 与 `mkdirSync(outDir)`；透传给每个 `runHostedWorker` |
| `src/headless-queue.js`: `runQueue(options, deps?)` | `validateRunQueueOptions` 增 `"cgroupRoot"`（`string \| null`） | ① **持锁前只读预检**：若队列目录已存在，只读读取 `state.json` 中已有任务的 `cwd`，与本次输入 `options.jobs` 的 `cwd` 合并，执行 `await assertCgroupRoot(cgroupRoot, [located.dir, ...allCwds])`，早于 `initializeQueue` 与 `acquireMutex`；② **持锁后复核**：在 `acquireMutex` 内加载最新 `state` 后再次校验全部既有与新增任务 `cwd` 均不与 `cgroupRoot` 重叠（防止预检与认领之间的竞态，冲突报 `INVALID_ARGUMENT` 且不认领锁）；③ **运行中新加任务复核**：`queue start` 运行期间经 `queue add` 收到新任务时，启动前同样校验其 `cwd` 不与 `cgroupRoot` 重叠（重叠则拒绝该任务入队，报 `INVALID_ARGUMENT`）；④ 透传 `cgroupRoot` 给 `runWorkerSubprocess`（`WORKER_SOURCE` 留在任务子组外），同步升级 `runWorkerSubprocess` 的动态 watchdog 时限与组级兜底清理 |

## 3. 启动前迁入协议（Pre-Exec Gate Shim · 双单向管道）

为确保**任务代码在执行第一条指令前已处于专属 `taskCgroup`**，同时**托管子进程留在组外**，且错误回传通道在目标启动前绝不提前关闭，使用**两条独立单向管道**（fd 3：`W → G` 指令通道；fd 4：`G → W` 状态回传通道）：

```mermaid
sequenceDiagram
  participant W as Hosted Worker（组外）
  participant K as Kernel cgroup2fs
  participant G as Gate Shim（Node 极简门控）
  participant T as 用户任务（pi / agent / command）
  W->>K: createTaskCgroup → R/pm-task-*
  W->>G: spawn Gate Shim（stdio: pipe,pipe,pipe,pipe[fd3 W->G],pipe[fd4 G->W]）
  G-->>W: fd4 写 "READY\n"；阻塞读 fd3 直至首行结束
  alt 握手/迁入前收到取消信号（options.signal / stop）
    W--xG: 关闭 fd3（不发 GO）并终止 G
    W->>K: removeTaskCgroup
    W-->>W: 返回既有停止结果（ok:false, reason:"stopped"，不报 CGROUP_UNAVAILABLE）
  else 正常迁入
    W->>K: write taskCgroup/cgroup.procs = G.pid
    W->>K: 核对 /proc/G.pid/cgroup 精确等于 taskCgroup.coord
    alt 迁入或核验失败
      W--xG: 关闭 fd3（不发 GO）并终止 G
      W->>K: removeTaskCgroup
      W-->>W: 抛 CGROUP_UNAVAILABLE
    else 迁入核验通过
      W->>G: fd3 写 "GO\n" 并关闭 fd3（保留 fd4 读端！）
      G->>K: 复核 /proc/self/cgroup 精确位于 taskCgroup.coord（或其子树）
      G->>T: spawn 目标命令（inherit stdin/stdout/stderr）
      alt 目标 spawn 成功
        G-->>W: fd4 写 "SPAWNED\n" 并关闭 fd4
        Note over T: 全部 fork / setsid / 孤儿进程自动继承 taskCgroup
        T-->>G: exit(code) 或 signal
        G-->>W: 原样透传退出码 / 信号并关闭 stdio
      else 目标 spawn 失败（ENOENT / EACCES 等）
        G-->>W: fd4 写 "SPAWN_ERROR\n" 并关闭 fd4，随后非零退出
        W-->>W: 按既有 runWorker 语义记为 spawn_failed（不误报 CGROUP_UNAVAILABLE）
      end
    end
  end
```

| 门控阶段与约束 | 精确规则 |
| --- | --- |
| 通道分离 | fd 3 仅 `W → G`（`W` 写、`G` 读），fd 4 仅 `G → W`（`G` 写、`W` 读）；`W` 发送 `"GO\n"` 后仅关闭 fd 3 写端，**保持 fd 4 读端打开**直至收到 `"SPAWNED\n"` / `"SPAWN_ERROR\n"` 或 fd 4 EOF |
| 按阶段解释 EOF | ① `READY` 前 fd 4 EOF → 归类为取消（若已中止）或 `CGROUP_UNAVAILABLE`；② `GO` 前 `G` 见 fd 3 EOF 或非 `"GO\n"` → `G` 绝不启动目标，立即非零退出；③ `GO` 后 `SPAWNED` 前 fd 4 EOF → 归类为取消（若已中止）或 `spawn_failed`；④ `SPAWNED` 后 fd 4 正常关闭，不影响目标命令运行 |
| 取消与环境失败分离 | 握手或迁入阶段被 `options.signal` / `stop`（含第 2 次 Ctrl-C、`--max-time`）中止时，清理 Gate Shim 与 `taskCgroup` 并返回既有停止结果（`ok: false, reason: "stopped"`，控制器落盘 `state: "stopped"`），**不得**错误归类为 `CGROUP_UNAVAILABLE` |
| 零 stdout/stderr 污染 | 门控握手仅走 fd 3 / fd 4，不向 stdout/stderr 写任何字节；目标命令的 stdin/stdout/stderr 与原 `runWorker` 管道逐字节一致 |
| 退出语义保真与 `bwrap` 兼容 | 目标以退出码 `c` 结束则 `G` 以 `c` 退出；以信号 `sig` 结束则 `G` 重置默认处理器并向自身发 `sig`。`pi --sandbox bwrap` 下 `G` 先入 `taskCgroup` 再启动 `bwrap`，`bwrap` 及其内部 PID namespace 进程均自动隶属 `taskCgroup` |

## 4. 冻结、恢复、终止、强杀兜底与清理规则

### 4.1 冻结（`freezeTaskCgroup`）

| 情形 | 行为与错误码 |
| --- | --- |
| 任务尚未收到 `"SPAWNED\n"` 或已结束（`populated 0`） | 抛 `CANNOT_PAUSE`（`"task process has not started or is ending"`） |
| 正常冻结 | 写 `cgroup.freeze = "1"`，每 `pollMs`（默认 `10ms`）读取 `cgroup.events` 与 `cgroup.freeze`；当 `populated 1` 且 `frozen 1` 且 `cgroup.freeze === "1"` 时成功返回句柄；`runWorker` 同步解除任务 `timeoutSeconds` 计时 |
| 冻结期间任务自然结束（`populated 0`） | 写回 `cgroup.freeze = "0"`，抛 `CANNOT_PAUSE`（`"task process is no longer running"`） |
| 3 秒内未达 `frozen 1` 或写读异常 | 立即回滚写 `cgroup.freeze = "0"` 并等待 `frozen 0`（3 秒）：<br>• 回滚成功：抛 `CANNOT_PAUSE`（`"cgroup could not be frozen within 3 seconds"`），任务照常运行；<br>• 回滚亦失败：抛 `CANNOT_PAUSE`，**不得写入 `pausedAt`**，不解除 `timeoutSeconds`，在错误上附加 `unresumed: [{ pid, startTime }]`（取自递归 `cgroup.procs` 的存活进程）与 `unresumedHandle`（`kind: "cgroup"`），由控制器/队列保留 `rollbackHandle` 与 `warnings[]`，允许后续通过 `control resume` / `queue resume` 重试解冻（与 T-086 §3.1/§3.3 语义完全一致） |

### 4.2 恢复（`unfreezeTaskCgroup`）

| 情形 | 行为与错误码 |
| --- | --- |
| 正常恢复 | 写 `cgroup.freeze = "0"`，轮询 `cgroup.events` 直至 `frozen 0`（3 秒上限）；成功后 `runWorker` 续计剩余 `timeoutSeconds` |
| cgroup 已被移除（`ENOENT`） | 视为已结束，幂等返回 |
| 写失败或 3 秒内未达 `frozen 0` | 抛 `CANNOT_PAUSE` 并附加 `unresumed: [{ pid, startTime }]` 与 `unresumedHandle`；控制器/队列保留原 `pausedAt`、`controlVersion + 1`、追加 `warnings[]` 并允许重试 `control resume` / `queue resume` |

### 4.3 终止、统一 Watchdog 预算、`SIGKILL` 恢复闭环与清理

| 情形 | 精确语义 |
| --- | --- |
| 逐 PID 信号身份保护（`SIGTERM` 与回退 `SIGKILL`） | 读取 `taskCgroup` 及所有子目录的 `cgroup.procs`（不跟随软链）后，对每个 PID 先采集 `/proc/<pid>/stat`（`startTime`）与 `/proc/<pid>/cgroup`，**仅当**发信号前复核 `/proc/<pid>/stat` 的 `startTime` 未变且 `/proc/<pid>/cgroup` 仍位于 `taskCgroup.coord`（或其子路径）内时才执行 `process.kill(pid, signal)`；跳过已退出（`ENOENT`/`ESRCH`）或已迁出/PID 复用的进程（同时承认纯 JS 复核仍有极短 TOCTOU 窗口，见 §0） |
| 组级终止（`terminateTaskCgroup`） | ① 先写 `cgroup.freeze = "0"` 解冻（允许目标响应 `SIGTERM`）；② 按上行身份+归属复核对递归成员发 `SIGTERM`；③ 等待 `populated 0` 最多 `killGraceMs`；④ 若仍 `populated 1`，优先写**内核原子** `taskCgroup/cgroup.kill = "1"`；仅在缺少 `cgroup.kill`（`ENOENT`）的旧内核上回退到带身份+归属复核的递归 `SIGKILL` 循环直至 `populated 0`（上限 `3000ms`）；⑤ `finally` 调用 `removeTaskCgroup` 自底向上清理空目录 |
| 统一 Watchdog 预算与外层兜底（`run-control.js` 与 `headless-queue.js`） | 托管子进程外层强杀时限在 `run-control.js`（`runHostedWorker`）与 `headless-queue.js`（`runWorkerSubprocess`）统一计算为：`hardKillMs = (killGraceMs ?? 5000) + CGROUP_CONTROL_BUDGET_MS + 5000`，其中 `CGROUP_CONTROL_BUDGET_MS = 9000`（覆盖最多 `3000ms` 在途冻结 + `3000ms` 回滚/解冻 + `3000ms` 组级强杀与清理；默认 `hardKillMs = 19000ms`），保证外层不会在 `terminateTaskCgroup` 完成前提前强杀托管子进程。同时托管子进程在创建 `taskCgroup` 后立即经 IPC 发送 `{ type: "cgroup-created", handle }` 给父运行器；若外层 `hardKillMs` 仍到期强杀托管子进程，父运行器立即对保存的 `handle` 执行兜底 `terminateTaskCgroup` + `removeTaskCgroup` |
| 运行器被 `SIGKILL` 后的解冻恢复闭环 | 组外的 detached IPC 托管子进程收到 `disconnect` 后：① 经 `controlChain` 排空任何进行中的 `freezeTaskCgroup`；② 调用解冻并在失败时执行**有界重试**（最多重试 `5` 次，间隔 `200ms` / `400ms` / `800ms` / `1000ms` / `1000ms`），绝不吞错即放弃；③ 解冻成功后恢复剩余 `timeoutSeconds` 计时（**仅解冻不强杀**，令任务自然完成或由自身 `timeoutSeconds` 结束）；④ 若 5 次重试后仍失败（例如外部永久撤销 `cgroup.freeze` 写权限），保留该句柄不再伪报已解冻，向 `stderr` 输出明确结构化告警（含确切 `taskCgroup.dir` 路径、当前剩余 PID 列表及人工恢复命令 `echo 0 > <taskCgroup.dir>/cgroup.freeze`），并在进程结束前再次尽力尝试解冻（诚实声明：永久失权时非特权进程无法保证必然解冻） |
| 正常退出后的目录清理 | `runWorker` `finally` 先独立 `try/catch` 确保 `frozenHandle` 与 `rollbackHandle` 均已解冻，再调用 `removeTaskCgroup`：若 `populated 0` 则自底向上 `rmdirSync` 清理干净；若用户任务主动留下脱离 stdio 的后台进程（未触发终止且 `populated 1`），保持解冻状态并宽容跳过 `EBUSY`，不误杀用户后台进程，不破坏任务正常退出码 `0` |

## 5. 文档更新范围（随实现阶段一并完成）

| 文件 | 更新内容 |
| --- | --- |
| [docs/headless.md](../headless.md) | 补充 `--cgroup-root DIR` 用法、`systemd-run --user --scope -p Delegate=yes` 手动启用示例、严格模式 `CGROUP_UNAVAILABLE` 规则及安全/权限边界 |
| [README.md](../../README.md)、[SKILL.md](../../SKILL.md)、[docs/testing.md](../testing.md) | 将 `cgroup v2`（C2）从未实现移至已实现（注明须显式传已委派 Linux `--cgroup-root`；保留非 Linux 运行中暂停、C3 合作式暂停、同 UID 恶意进程非安全沙箱与外部失权限制） |
| [docs/designs/079-capability-completion.md](../designs/079-capability-completion.md) | 同步 §1、§8 的 C2 交付状态，并修正 §8 第 220 行过时的混合授权措辞以对齐 [AGENTS.md](../../AGENTS.md) |

## 6. 分工与必测验收清单（高风险）

| 角色 | 允许修改文件 | 模型与隔离规则（按当前已确认运行配置与 [AGENTS.md](../../AGENTS.md)） |
| --- | --- | --- |
| 实现（`E-RUN-CONTROL-C2-IMPL`） | `src/cgroup-freeze.js`、`src/headless.js`、`src/run-control.js`、`src/headless-jobs.js`、`src/headless-queue.js`、`src/headless-cli.js`、`test/cgroup-freeze.test.js` 及 §5 所列文档 | 当前配置的 `write` 类型；失败测试先行 |
| 独立验收测试（`E-RUN-CONTROL-C2-TEST`） | 仅 `test/cgroup-freeze-acceptance.test.js` | 独立新上下文（当前配置的 `test` 类型），只看本契约与公开 CLI/API，使用模拟命令与合成临时目录，含真实 Linux 委派 cgroup v2 用例（在委派可用时实测，不可用时显式标注跳过原因而非伪造通过） |
| 推送前审查 | 只读 | 独立新上下文（当前配置的 `review` 类型，经无头 CLI），最多 3 轮（中/高级 bug 修复后必审）；精确 Node `22.13.0` 与 `26.13.1` 跑**全量测试** |

### 必测验收项

| 组 | 场景 |
| --- | --- |
| 1. 严格校验与拒绝（零副作用） | `run`/`jobs` 传 `--cgroup-root` 缺 `--control-dir` → `INVALID_ARGUMENT`；非 Linux 模拟 → `CGROUP_UNAVAILABLE`；符号链接目标/内部路径段与目录双向重叠（含 `queue start` 不传 `--file` 时与已有队列任务 `cwd` 重叠及运行中 `queue add` 重叠）→ `INVALID_ARGUMENT`；不存在目录、非 `cgroup2fs`（如 `/tmp`）、裸挂载点根、`threaded`/`domain invalid` 子树、无目标/LCA 写权限（允许只读源叶子 + 可写 LCA）、坐标核验失败或活体探针迁入/冻融失败 → `CGROUP_UNAVAILABLE`；非 `/` `mountRoot` bind-mount 在权限与活体探测正常时须预检通过、`cgroupCoord` 映射精确且迁入成功；所有拒绝均早于 `outDir`/`--out`/`controlDir`/`queueDir` 创建且不留探测子组，绝不静默降级为 C1 session 冻结 |
| 2. 真实 Linux 委派 `cgroup v2` 生命周期（`run` / `jobs` / `queue`） | Gate Shim 双单向管道（fd 3/4）：任务代码启动前即已在 `taskCgroup` 内（核对 `/proc/self/cgroup`）、目标不存在回传 `SPAWN_ERROR` → `spawn_failed`、握手期取消返回 `stopped` 而非 `CGROUP_UNAVAILABLE`；任务派生 `setsid()` 脱离 session 且脱离父进程的后台守护进程时，执行 `control hold` / `queue hold` 后该守护进程**同样停止心跳**（`cgroup.events` 为 `frozen 1`）且控制器/其它并发任务不受影响；`resume` 后恢复心跳（`frozen 0`）；暂停时间不耗 `timeoutSeconds`；超时 / 第 2 次 Ctrl-C / `--max-time` 在动态 watchdog 预算内经身份复核 `SIGTERM → cgroup.kill` 彻底清理含 `setsid()` 守护进程在内的全部成员并删除 `taskCgroup`（含 `queue` 场景） |
| 3. `SIGKILL` 兜底、外层兜底与故障恢复 | 运行器被 `SIGKILL`（暂停中与冻结进行中）后组外托管子进程自动重试写 `cgroup.freeze = "0"` 解冻不强杀；模拟永久失权导致 5 次重试皆失败时输出含 `taskCgroup.dir` 与 PID 的明确告警而不吞错；托管子进程卡死触发 `hardKillMs` 后父运行器经 `cgroup-created` 句柄执行组级兜底终止与清理；冻结 3 秒超时回滚写 `"0"` 报 `CANNOT_PAUSE` 且任务继续；冻结失败且回滚解冻失败不写 `pausedAt`、保留 `unresumed`/`warnings[]` 且不解除 `timeoutSeconds` 并可 `resume` 重试；恢复失败保留原 `pausedAt`/`warnings[]` 报 `CANNOT_PAUSE` 且可重试；无 `cgroup.kill` 时带身份+归属复核的 `SIGKILL` 回退路径；递归子 cgroup 清理 |
| 4. 零回归 | 未传 `--cgroup-root` / `cgroupRoot` 时 `run`、`jobs`、`queue` 与 `runWorker` 行为、输出与闭合快照逐字节不变；`--help` 符合 §1.1 且不破坏 `pause-more-acceptance`；精确 Node `22.13.0` 与 `26.13.1` **全量测试**无退化 |
