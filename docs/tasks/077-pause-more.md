# T-077：队列暂停支持无沙箱、agent与其它命令

来源：`U-FINISH-REST-4`；计划项`H-PAUSE-MORE`。在[T-070](070-queue-pause.md)上扩大范围；未提到的规则（3秒时限、进程号核对、失败即恢复、超时不计暂停、两次Ctrl-C、状态字段）对新范围同样适用。

## 1. 能暂停什么

| 任务 | `queue hold` |
| --- | --- |
| Linux，`cli: pi`且`sandbox: bwrap` | 不变 |
| Linux，`cli: pi`且`sandbox: none` | 可以 |
| Linux，agent任务 | 可以 |
| Linux，其它`command`任务 | 可以 |
| 非Linux、进程还没启动或正在结束 | `CANNOT_PAUSE`，不变 |

`run`与`jobs`仍不提供暂停：没有控制通道，需要暂停的任务用`queue`。

## 2. 无沙箱任务的范围

没有独立的进程空间，后代可能脱离父进程。任务进程由队列以新会话（session）启动。

| 进程 | 处理 |
| --- | --- |
| 任务进程的后代 | 冻结 |
| 父进程已退出、但会话ID仍是任务会话的进程 | 冻结；核对进程启动时间，确认会话属于本任务 |
| 既不是后代、又换了会话的进程（例如自己转入后台的守护程序） | 无法可靠识别，不冻结；作为已知限制写进文档 |
| 其它任务、队列程序、监看进程、用户的其它进程 | 绝不发信号 |

| 情形 | 规则 |
| --- | --- |
| 队列程序被强杀 | 监看进程恢复被冻结的进程，再按现有规则结束任务；不留下永久冻结的进程 |
| 第二次Ctrl-C、任务超时 | 已冻结的全部恢复并终止，包括上表第二行的进程 |
| 没有暂停过的任务 | 启动、结束、输出与状态文件与现在完全相同 |

## 3. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/headless.md` | 更新能暂停什么；已知限制：脱离会话的后台程序继续运行；agent的网络连接可能断开，能否继续由该agent决定，未逐一实测 |
| `README.md` `SKILL.md` `docs/testing.md` `queue --help` | 只改有关之处；README“还不能做什么”的对应行改为只剩`run`/`jobs`与非Linux |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/process-freeze.js` `src/headless-queue.js` `src/headless.js` `src/headless-cli.js` `test/pause-more.test.js` 上节文档；`test/queue-pause*.test.js`等已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/pause-more-acceptance.test.js`：各表各行，只用公开CLI与模拟命令；含脱离父进程但同会话的后代、不得误伤的无关进程；失败时也要清理所有进程 |

不调用任何模型，只用合成临时目录。
