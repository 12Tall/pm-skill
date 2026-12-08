# T-070：暂停与恢复运行中的队列任务

来源：`U-BUILD-FOUR`、`O-PAUSE-FEASIBLE`；计划项`H-QUEUE-PAUSE`。修改[T-037](037-task-queue.md)中“运行中的任务不能暂停”的部分，其它不变。

```mermaid
flowchart LR
  R[running] -->|"hold：冻结全部进程"| P["running + pausedAt"] -->|resume| R
  R -->|"不支持或冻结不完整"| E["CANNOT_PAUSE，任务照常运行"]
```

暂停 = 冻结进程（`SIGSTOP`），内存与现场保留；不是终止，也不保存到磁盘。

## 1. 能暂停什么

| 任务 | `queue hold` |
| --- | --- |
| Linux，`cli: pi`且`sandbox: bwrap`，进程已启动 | 可以：沙箱有独立的进程空间，后代不会脱离 |
| `sandbox: none`、agent或其它命令、非Linux、进程还没启动或正在结束 | `CANNOT_PAUSE`，消息写明原因，任务不受影响 |
| 已暂停的再次`hold` | `INVALID_STATE` |
| `decide --action first`而冲突任务在运行或已暂停 | 仍为`CANNOT_PAUSE`：冻结在写到一半时让别人写同一位置不安全 |

## 2. 冻结与恢复

| 项 | 规则 |
| --- | --- |
| 范围 | 沙箱进程及其全部后代。命令工具会另开进程组，所以按`/proc`的父子关系查找，不能只对一个进程组发信号 |
| 完整 | 反复查找并冻结，直到所有后代（僵尸除外）都停止且没有新后代，才算成功；限时3秒 |
| 失败 | 超时或出错：恢复所有已冻结的进程，返回`CANNOT_PAUSE` |
| 进程号复用 | 发信号前核对进程启动时间；只对本任务的后代发信号 |
| 不冻结 | 队列程序与监看沙箱的进程 |
| `resume` | 恢复全部后代，去掉`pausedAt`；已有的对未启动任务的`hold`/`resume`不变 |
| 超时 | 暂停的时间不计入`timeoutSeconds`；恢复后用剩余时间。`durationMs`仍是总经过时间 |

## 3. 队列

| 情形 | 规则 |
| --- | --- |
| 状态 | `state`仍为`running`，`queue status`中该任务另有`pausedAt`（ISO UTC）；没暂停过的任务与以前的输出、状态文件完全相同；旧状态文件可读 |
| 并发与冲突 | 暂停的任务仍占一个位置，仍占写入位置 |
| `--exit-when-idle` | 有暂停的任务就不算空闲 |
| 第一次Ctrl-C | 同以前：不再启动新任务，等运行中的；若有暂停的，向stderr提示一次任务名与“resume或再按一次Ctrl-C”；此时仍接受`resume` |
| 第二次Ctrl-C | 已暂停的也必须被终止，记为`failed`；不留下冻结的进程 |
| 队列程序被强杀 | 监看进程发现后恢复沙箱，不留下永久冻结的进程；下次启动时记为`interrupted`，去掉`pausedAt` |
| 任务在暂停时消失 | 照常记录结果，去掉`pausedAt` |

`run`与`jobs`不提供暂停，行为与输出不变。不新增权限，不改沙箱参数。

## 4. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/headless.md` | 能暂停什么、上述规则；**限制**：暂停期间模型连接可能断开，恢复后由pi重试，也可能以`model_error`失败；正在运行的命令可能在恢复后因命令超时被终止，由模型重新运行，因此不要在有不可重复副作用的命令中暂停；内存不释放；电脑重启后现场丢失 |
| `docs/headless.md`实测记录 | 一行：Linux x64，pi真实任务，分别冻结60秒（命令中）与200秒（模型回复前后），任务最终成功，前一个命令被重新运行了一次 |
| `README.md` `SKILL.md` `docs/testing.md` `queue --help` | 只改有关之处；“暂停运行中的任务”不再写未实现，改写限制 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/headless.js` `src/headless-queue.js` `src/headless-cli.js` `src/process-freeze.js` `test/queue-pause.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/queue-pause-acceptance.test.js`：各表各行，只用公开CLI；沿用现有headless测试的模拟pi做法，含另开进程组的后代；没有可用的`bwrap`时明确skip并写原因，不得假通过；失败时也要清理所有进程 |

不调用任何模型，只用合成临时项目。
