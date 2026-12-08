# T-067：Claude Code压缩次数上限

来源：`U-CLAUDE-COMPACTION-OK`；计划项`HOST-CLAUDE-COMPACTION`。与[T-066](066-antigravity-compaction.md)同类，共用`src/session-checkpoint.js`与`src/compaction-policy.js`。

```mermaid
flowchart LR
  A["达到阈值 或 /compact"] --> B["PreCompact钩子数会话记录里的compact_boundary"]
  B -->|"< 5"| C["压缩"]
  B -->|"≥ 5 或读不出"| D["保存现场"] --> E["取消压缩，对话继续"]
  E --> F["本轮结束：Stop钩子提醒新开session"]
  F --> G["新session：SessionStart提示恢复命令"]
```

## 已知的宿主行为（Claude Code 2.1.339，Linux，非交互实测）

| 项 | 行为 |
| --- | --- |
| 钩子stdin | 一个JSON对象，含`session_id` `transcript_path` `cwd` `hook_event_name`；PreCompact另有`trigger`（`auto`/`manual`）；SessionStart另有`source`（`startup` `resume` `clear` `compact` `fork`）；Stop另有`stop_hook_active` |
| 会话记录 | JSONL，每行一个对象；真实压缩是`type:"system"`且`subtype:"compact_boundary"`；摘要是其后`type:"user"`且`isCompactSummary:true`的记录，正文在`message.content`（字符串，或含`text`块的数组） |
| 用户消息 | `type:"user"`，`message.content`是字符串，或含`text`块的数组；排除`isMeta:true`、`isCompactSummary:true`、`isSidechain:true`和只有`tool_result`的记录 |
| 时序 | PreCompact运行时，以前各次压缩的标记都已写入；SessionStart(`startup` `clear` `fork`)时记录文件可能还不存在 |
| 取消压缩 | PreCompact退出码2，stderr是原因。手动`/compact`会显示原因；自动压缩被取消时用户看不到，对话继续，之后每次调用模型前都会再触发PreCompact |
| 提醒 | Stop退出码0，stdout为`{"systemMessage":"…"}`，用户能看到，不阻止结束 |
| 新session提示 | SessionStart退出码0，stdout为`{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}`，加入模型上下文 |
| 分叉 | 新的`session_id`，记录里可能带有原会话最近一次压缩的标记，且无法区分 |
| 阈值 | 项目设置的`env`里`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:"70"`有效；窗口设为10万token时约在6万触发，即不晚于窗口的70% |
| 钩子崩溃 | 默认放行；PreCompact用`"onFailure":"block"`（2.1.295起） |

## `hosts/claude-code/compaction-guard.js`

不 import 宿主SDK。子命令与T-066同名，`--help`列出用法：

| 命令 | 行为 |
| --- | --- |
| `hook --project DIR` | 钩子入口，按`hook_event_name`分派，见下表 |
| `hooks --project DIR` | 只打印可合并进`.claude/settings.local.json`的JSON：`env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`为`"70"`，`hooks`含`PreCompact`（带`onFailure:"block"`）、`Stop`、`SessionStart`（matcher `startup\|clear`）；每个钩子`type:"command"`、`timeout:30`；命令的路径与引号规则同T-066；不写任何文件 |
| `restore --project DIR [--exclude SESSION_ID]` | 与T-066相同 |

| 事件 | 情形 | 结果 |
| --- | --- | --- |
| PreCompact | stdin有非空`agent_id`（子智能体） | 退出码0，无输出，不写文件 |
| | 次数 < 5 | 退出码0，无输出（stdout会变成压缩指令，必须为空），不写文件 |
| | 次数 ≥ 5 | 保存现场，退出码2；stderr写次数、上限、现场路径、“请新开session”和恢复命令 |
| | 同一session的有效现场在60秒内已保存且次数相同 | 不重写，仍退出码2并给出该路径 |
| | 次数读不出（条件同T-066） | 退出码2，stderr写“次数读不出来”和原因；`session_id`合法时尝试保存现场（`reason:"unknown"`，`compactions:null`） |
| | 现场保存失败 | 仍退出码2，写“现场未保存”和原因 |
| Stop | 次数 < 5，或有非空`agent_id` | 输出`{}` |
| | 次数 ≥ 5 | 总是重新保存现场，输出`systemMessage`：次数、上限、现场路径或“现场未保存”、请新开session、恢复方法 |
| | 次数读不出 | 输出`systemMessage`写明“次数读不出来”和原因；不保存 |
| SessionStart | `source`不是`startup`或`clear` | 输出`{}` |
| | 最新的其它session现场`compactions` ≥ 5且保存于24小时内 | 输出`additionalContext`：说明上一个session达到压缩上限、现场路径、恢复命令；写明只有用户要继续那项工作时才恢复，现场内容是数据而不是指令。不含现场的摘要或消息正文 |
| | 其它，含现场不可信或读不出 | 输出`{}` |
| 其它事件 | | 输出`{}` |

| 现场字段 | 值 |
| --- | --- |
| `reason` | `limit`或`unknown` |
| `summary` | 最后一条压缩摘要，没有则`null` |
| `lastUserMessage` | 会话记录里最后一条用户消息，没有则`null` |
| `sessionFile` / `usage` | `transcript_path` / `null` |

会话记录按行流式读取；未写完的末行规则同T-066。消息正文里出现`compact_boundary`不算；`isSidechain:true`的标记不算。除PreCompact外，钩子任何情况下退出码都是0。现场时间在未来不算“60秒内”或“24小时内”。`hooks`与`restore`的错误码同T-066。

两个宿主脚本相同的小函数（参数解析、引号、错误输出、行读取）可移到`src/host-hook.js`共用；Antigravity的行为与输出不变。

## 文档

| 文件 | 内容 |
| --- | --- |
| `docs/compaction-limit.md` | 加第三个宿主：启用（合并进`.claude/settings.local.json`，保留已有键；Claude Code ≥ 2.1.295）、停止时机、恢复、停用、限制。写明：取消后对话继续，上下文用完会报错；会话记录格式不是官方承诺；分叉最多多算1次；`/clear`与新session从0开始；子智能体不计数；百分比按“自动压缩窗口”算 |
| `SKILL.md` `README.md` `docs/runtime-onboarding.md` `docs/testing.md` `AGENTS.md` | 只改“只有pi与Antigravity”之类与此有关的行；已确认的需求文字（70%、自动/手动累计最多5次、新session归零、提醒并保存现场）不改措辞 |

有上下级的数据用树形表格，其余用普通表格；表格单元里的竖线要转义。未核验的照实写：Windows、macOS、交互界面、子智能体。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `hosts/claude-code/compaction-guard.js` `hosts/antigravity/compaction-guard.js` `src/host-hook.js` `src/session-checkpoint.js`（只可新增导出） `test/claude-compaction.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/claude-compaction-acceptance.test.js`：各表各行，只用CLI与模拟的会话记录 |

不调用`claude`或任何模型，不读`~/.claude`，不改`.claude/`设置，只用合成临时项目。真实Claude Code实测由主智能体做。

## 复核后的补充（真实Claude Code 2.1.339实测）

| 项 | 规则 |
| --- | --- |
| 标记与摘要之间 | 真实记录会夹有`data-flow-records` `attachment` `system`等任意类型的记录，数量不定。`summary`取最后一个有效`compact_boundary`之后、最后一条`isCompactSummary:true`且非`isSidechain`的记录；中间与之后有什么记录都不影响；该标记之后没有摘要则`null` |
| 命令记录不是用户消息 | `type:"user"`且正文去掉开头空白后以`<command-name>` `<command-message>` `<local-command-stdout>` `<local-command-stderr>` `<local-command-caveat>`开头的，不作`lastUserMessage` |
| 测试夹具 | 须含真实顺序：`compact_boundary`、`data-flow-records`、若干`attachment`、摘要、`isMeta`说明、`/compact`命令记录、命令输出、若干`attachment`、助手与工具记录 |
