# T-066：Antigravity CLI压缩次数上限；智能体空回答

来源：`U-AGY-ADAPTER-OK`；计划项`HOST-AGY-COMPACTION` `E-AGENT-EMPTY-OUTPUT`。实测依据：`O-AGY-TEST-RESULT`（`agy` 1.5.26，Linux）。

```mermaid
flowchart LR
  A["agy每次调用模型之前"] --> B["PreInvocation钩子数会话记录里的CHECKPOINT"]
  B -->|"< 5"| C["输出 {}，继续"]
  B -->|"≥ 5 或读不出"| D["保存现场"] --> E["停止本轮，提醒新开session"]
  E --> F["新session：restore命令"]
```

## 已知的宿主行为（实测，按此实现）

| 项 | 行为 |
| --- | --- |
| 钩子文件 | 项目`.agents/hooks.json`：`{"<名称>":{"PreInvocation":[{"type":"command","command":"<shell命令>","timeout":30}]}}` |
| 钩子stdin | 一个JSON对象，含`conversationId` `transcriptPath` `hookEventName` `lastUserInput` `cwd` `workspacePaths` `invocationNum`等 |
| 会话记录 | JSONL，每行一个对象；真实压缩是`type:"CHECKPOINT"`、`status:"DONE"`，摘要在`content` |
| 时序 | 压缩发生在钩子之后、同一次模型调用之内，所以第5次压缩后还会完成一次调用，下一次调用前才被停止；不会有第6次 |
| 停止并提醒 | stdout为`{"injectSteps":[{"errorMessage":{"userMessage":"…"}}],"terminationBehavior":"terminate"}` |
| 钩子失败 | 宿主可能放行，所以钩子自己必须捕获一切错误并以退出码0输出决定 |
| 70%阈值 | 由启动`agy`时的环境变量`AGY_CLI_AUTO_COMPACT_OVERRIDE=70%`决定，钩子不能设置 |
| 非交互的`/compact` | 没有真实压缩，模型却说完成；只数CHECKPOINT，不信模型文字 |

## 第1部分：压缩上限

### 共用模块 `src/session-checkpoint.js`

把`hosts/pi/compaction-guard.js`里与pi无关的现场读写、Git与计划收集原样移入并导出，两个宿主都用它：

| 导出 | 作用 |
| --- | --- |
| `saveSessionCheckpoint({cwd, sessionId, sessionFile, compactions, reason, usage, summary, lastUserMessage})` | 收集Git与计划、校验、原子写入`<cwd>/.pm/checkpoints/<sessionId>.json`并回读；返回`{checkpoint, path}`；失败抛错。`summary`截到32000、`lastUserMessage`截到4000个UTF-16单元 |
| `latestSessionCheckpoint(cwd, currentSessionId)` | 最新的其它session现场`{checkpoint, path}`，没有返回`null`；`currentSessionId`可为`null`（不排除任何session） |

pi的行为、文件格式、权限、错误与提示文字不变；现有pi测试不改断言。

### `hosts/antigravity/compaction-guard.js`

不 import 任何宿主SDK。三个子命令，`--help`列出用法：

| 命令 | 行为 |
| --- | --- |
| `hook --project DIR` | 钩子入口，读stdin，见下表 |
| `hooks --project DIR` | 只打印可放入`.agents/hooks.json`的JSON，名称`pm-compaction-limit`，`timeout`30；命令使用绝对的Node真实路径（`process.execPath`的realpath）、本脚本绝对路径和项目绝对路径，各参数按POSIX shell安全加引号；不写任何文件 |
| `restore --project DIR [--exclude SESSION_ID]` | 打印`{"path","checkpoint"}`一行JSON；没有现场打印`null`；只读 |

| `hook`情形 | stdout（退出码总是0） |
| --- | --- |
| `hookEventName`不是`PreInvocation` | `{}` |
| 次数 < 5 | `{}`，不写文件 |
| 次数 ≥ 5 | 保存现场（`reason:"limit"`，`compactions`为次数，`summary`为最后一个CHECKPOINT的`content`，`lastUserMessage`为`lastUserInput`，`usage:null`，`sessionFile`为`transcriptPath`），再停止；提醒含次数、上限、现场路径、“请新开session”与恢复命令 |
| 现场保存失败 | 仍停止；提醒写“现场未保存”和原因，不冒充已保存 |
| 次数读不出（stdin不是合法对象、缺`conversationId`或`transcriptPath`、文件不存在或不是普通文件、某一完整行不是JSON对象） | 停止；提醒写“次数读不出来”和原因；能取得合法`conversationId`时仍尝试保存现场（`reason:"unknown"`，`compactions:null`） |
| 会话记录最后一行没有换行符且不能解析 | 视为正在写入，忽略这一行 |

上限取`src/compaction-policy.js`的`MAX_COMPACTIONS`，决定用`decideCompaction`。会话记录按行流式读取，不整份载入。只有`type`为`CHECKPOINT`且`status`为`DONE`（或没有`status`）才计数；消息正文里出现“CHECKPOINT”不算。每个`conversationId`只数自己的记录，所以新session与子智能体各自从0开始。

`hooks`与`restore`的错误：一行`{"error":{"code","message"}}`写到stderr，退出码1。参数错误`INVALID_ARGUMENT`；项目目录不存在`INVALID_ARGUMENT`；Windows上`hooks`为`UNSUPPORTED_PLATFORM`（引号规则未核验）；`restore`遇到符号链接等不可信现场为`INVALID_CHECKPOINT`。`hook`的参数错误也按“次数读不出来”停止。

## 第2部分：智能体空回答

| 派工方式 | 退出码0但输出只有空白 |
| --- | --- |
| 运行配置`agents`登记的智能体（`via: agent`） | `ok:false`，`reason:"empty_output"`，保留`stderr`与`exitCode:0` |
| 直接写argv的普通命令 | 不变，仍是成功 |
| pi | 不变 |

`timeout` `stopped` `spawn_failed` `exit_nonzero`优先于`empty_output`。`run`、`jobs`、循环与队列用同一判断，退出码按已有规则。

## 文档

| 文件 | 内容 |
| --- | --- |
| `docs/compaction-limit.md` | 改为pi与Antigravity CLI两个宿主；后者的启用（`hooks`的输出放入`.agents/hooks.json`，已有文件时合并这个键；用`AGY_CLI_AUTO_COMPACT_OVERRIDE=70% agy`启动）、停止时机、恢复、停用（删去这个键）、限制 |
| `SKILL.md` `README.md` `docs/runtime-onboarding.md` `docs/testing.md` `AGENTS.md` | 只改“仅pi”之类与此有关的行；README不写未实测的结论 |
| `docs/headless.md` | `empty_output`也适用于登记的智能体 |

有上下级的数据用树形表格，其余用普通表格；表格单元里的竖线要转义。未实测的写“未核验”：Windows、macOS、交互模式手动压缩。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/session-checkpoint.js` `hosts/pi/compaction-guard.js` `hosts/antigravity/compaction-guard.js` `src/headless.js` `test/antigravity.test.js` `test/headless.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/antigravity-acceptance.test.js`：两部分各行，只用公开导出与CLI，用模拟的会话记录和模拟智能体命令 |

改pi集成前完整阅读已安装pi的扩展文档。不调用`agy`或任何模型，不读`~/.gemini`，只用合成临时项目。真实`agy`实测由主智能体做。
