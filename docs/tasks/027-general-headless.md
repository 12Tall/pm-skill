# T-027：通用无头子智能体；自进化仅限本仓库（契约）

来源`U-HEADLESS-GENERAL`（用户原话）：“the self-evelution is the feature for this repo only, there is no dedicated limits for headless agents, users can choose a command/time or jobs loop or whatever”。

本契约修改[T-026](026-headless-evolution.md)，冲突时以本文为准；未提到的行为不变。约束同T-026：JavaScript ESM、仅Node内置模块、Node>=22.13.0、不经shell、不改`package.json`。

## 1. 任务（`src/headless.js`）

`validateTask`接受两种闭合形状：

**pi预设**：T-026的字段，另加可选`sandbox`：`"bwrap"`（默认）或`"none"`。`none`由用户明确选择，直接以当前用户权限和环境运行同样的pi参数，不需要bwrap。选`bwrap`而它不可用时仍抛`SANDBOX_UNAVAILABLE`，不自动降级。

**自选命令**：`{command, cwd, prompt?, timeoutSeconds?}`。
- `command`：非空字符串数组，首项非空，各项不含NUL。可以是任何CLI。不能与`cli`/`model`/`mode`/`sandbox`同时出现（`INVALID_ARGUMENT`）。
- `prompt`可省略（归一为null）；提供时非空白、不含NUL。`command`中**整项等于**`{prompt}`的元素替换为任务说明（此时不超过100000字节）；没有该占位时任务说明写入stdin后关闭，不限大小。没有prompt时stdin为`ignore`，出现`{prompt}`占位则`INVALID_ARGUMENT`。子进程提前关闭stdin（EPIPE）不得使宿主崩溃。
- 以当前用户权限和环境直接运行，不加沙箱；权限由用户选的命令和参数决定。

两种形状的`timeoutSeconds`均为整数0..2147483，`0`表示不限时，默认1800（上界仅来自Node定时器）。

`buildWorkerArgv`只用于pi预设；对自选命令抛`INVALID_ARGUMENT`。

`runWorker`对自选命令：`text`是完整stdout（UTF-8）；`ok`要求未超时、退出码0、无signal。空输出也算成功。`reason`只会是`timeout`、`spawn_failed`、`exit_nonzero`或null。`model`为null，`usage`全0，`turns`为0。进程组清理、stderr截断、logFile规则不变。增加可选`options.signal`（AbortSignal）：中止时按超时同样的方式收掉进程组，`reason`为`stopped`（优先级最高，两种形状都适用）；已中止时不启动进程。

## 2. `headless-cli.js run`

```
run --cwd DIR --out FILE --model P/ID --mode read-only|write --prompt-file FILE [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS]
run --cwd DIR --out FILE [--prompt-file FILE] [--timeout SECONDS] -- COMMAND [ARGS...]
```

第一个独立的`--`之后全部原样作为`command`。输出、退出码约定不变。

## 3. `headless-cli.js jobs`：多任务与循环

```
jobs --file JOBS.json --out-dir DIR [--concurrency N] [--repeat N] [--interval SECONDS] [--max-time SECONDS] [--stop-on-fail]
```

- `JOBS.json`：闭合对象`{"jobs":[...]}`，至少一个，数量不设上限。每个job是任务形状加必填`name`（`^[a-z0-9][a-z0-9-]{0,63}$`，不重复）；可用`promptFile`代替`prompt`（两者不同时出现）。`cwd`与`promptFile`的相对路径按JOBS.json所在目录解析。全部校验通过后才启动第一个进程。`promptFile`每轮重新读取，便于在循环中更新说明；运行中读取失败记为该job失败，`reason`为`prompt_unreadable`。
- `--concurrency`：正整数，默认1。`--repeat`：轮数，默认1，`0`表示一直循环。`--interval`：两轮之间等待秒数，默认0。`--max-time`：整个运行的总秒数，到时停止正在运行的任务并结束；默认不限。`--stop-on-fail`：任一任务失败后不再启动新任务，已在运行的正常完成。
- 一轮全部结束才开始下一轮。不自动重试，不检查任务之间是否改同一批文件；由用户安排。
- `--out-dir`不得已存在，由命令创建（0700），且不在任何job的`cwd`内。每个任务的输出写`round-<n>/<name>.txt`（0600，n从1起，失败也写已有输出）。每完成一个任务，向`results.jsonl`（0600）和stdout各追加一行JSON：`{round,name,ok,reason,exitCode,signal,durationMs,model,usage,out}`。
- 结束时stdout最后一行：`{"summary":{rounds,completed,failed,stoppedBy}}`。`rounds`是全部任务都跑完的轮数，`completed`是成功任务数，`failed`含`stopped`；`stoppedBy`为`"repeat"`、`"max-time"`、`"fail"`或`"signal"`。
- SIGINT/SIGTERM：停止正在运行的任务，写完结果与summary再退出。
- 退出码：没有失败任务为0；有任务失败或因信号停止为2；参数或环境错误为1。到达`--max-time`本身不算失败，但被它停止的任务计入`failed`。
- 长时间循环不得在内存里累积每轮输出。

编排逻辑放在新文件`src/headless-jobs.js`：导出`validateJobs(value, {baseDir})`与`runJobs(jobs, options, deps={})`；`deps`可替换`runWorker`、`now`、`sleep`。

## 4. 自进化仅限本仓库（`src/evolve.js`、`src/evolve-cli.js`）

- `runCycle`预检最先检查，`eligible`命令同样检查：`project`根目录的`package.json`可解析且`name`为`"pm-skill"`，并存在`SKILL.md`与`src/evolve.js`；否则抛`NOT_THIS_REPO`，不读数据库、不调用模型、不建文件。这是误用防护，不是身份认证。
- 自进化的规划/实现/测试仍固定使用pi预设、`sandbox:"bwrap"`和原有门禁，不受上文放宽影响。`src/headless-jobs.js`由现有`src/headless*.js`保护规则覆盖。
- `runCycle`自身的`timeoutSeconds`规则不变（1..7200）。

## 5. 分工

- 实现（sol）只写：`src/headless.js`、`src/headless-cli.js`、`src/headless-jobs.js`、`src/evolve.js`、`src/evolve-cli.js`、`test/headless.test.js`、`test/evolve.test.js`、`test/headless-jobs.test.js`。
- 独立测试（sol，另一上下文与工作树，看不到新实现）只写：`test/headless-acceptance.test.js`、`test/evolve-acceptance.test.js`、`test/headless-jobs-acceptance.test.js`。按本契约修改已过时的断言，并新增覆盖；不调用真实模型，不访问网络。
- 主智能体：本契约、使用文档、SKILL/README、合并复核、真实调用。
- 验收：`npm test`；`node --test test/headless.test.js test/headless-jobs.test.js test/evolve.test.js test/headless-acceptance.test.js test/headless-jobs-acceptance.test.js test/evolve-acceptance.test.js`。

## 6. 复核后的澄清（与上文冲突时以本节为准）

| 项 | 规则 |
| --- | --- |
| `rounds` | 只计全部任务自行结束的轮；含`stopped`任务的轮不计 |
| 超时/中止 | 主进程已退出但后代仍占用输出管道时，仍对整个进程组SIGTERM→SIGKILL，`runWorker`必须返回 |
| jobs中的pi+bwrap | `cwd`是Git工作树（`.git`为文件）时，与`run`一样把公共Git目录作为`gitDir`传入；两处共用同一实现 |
| 任务的stderr | 非空时写`round-<n>/<name>.stderr.txt`（0600，最后4000字符）；结果行字段不变 |
