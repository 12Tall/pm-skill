# pi、Antigravity CLI与Claude Code压缩次数上限

每个session最多5次真实压缩；达到上限后保存现场并提醒新开session。现场按下表存放。

```mermaid
flowchart LR
  A["真实压缩记录"] --> B{"已完成 < 5次?"}
  B -->|是| C[继续]
  B -->|否| D[保存现场] --> E[拦截压缩或下一次调用]
  E --> F[提醒新开session] --> G[新session读取现场]
```

## 宿主差异

| 项 | pi | Antigravity CLI | Claude Code |
| --- | --- | --- | --- |
| 实现 | `hosts/pi/compaction-settings.js`设置命令 + `compaction-guard.js`扩展 | `hosts/antigravity/compaction-guard.js`命令钩子 | `hosts/claude-code/compaction-guard.js`命令钩子 |
| 70%触发 | 按每个模型的上下文窗口写入pi项目设置 | 启动时环境变量`AGY_CLI_AUTO_COMPACT_OVERRIDE=70%` | 项目设置`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:"70"` |
| 检查时机 | 压缩开始前 | 每次模型调用前的`PreInvocation` | 压缩开始前的`PreCompact` |
| 强制约定注入 | 每次`before_agent_start` | `SessionStart`；每次压缩后的首次`PreInvocation` | 四类`SessionStart` |
| 第5次之后 | 第6次压缩被取消 | 第5次压缩所在调用完成；下一次调用前停止，因此不会发生第6次 | 第6次压缩被取消；对话继续，`Stop`再提醒 |
| 计数来源 | pi session里的`compaction`记录 | 当前`conversationId`的JSONL中`CHECKPOINT`且`status:DONE`或无`status` | 当前记录JSONL中`type:"system"`且`subtype:"compact_boundary"` |
| 恢复 | `/pm-restore` | `restore --project DIR [--exclude SESSION_ID]` | `restore --project DIR [--exclude SESSION_ID]` |

## 检查是否已启用

每次加载按实际宿主运行一次；命令只读，不调用模型、不访问网络。

```sh
node /绝对路径/pm-skill/src/host-check-cli.js check --project /绝对路径/项目 --host claude-code|pi|antigravity
```

| 宿主 | 检查项 |
| --- | --- |
| Claude Code | `trigger70`、`hook.PreCompact`、`hook.Stop`、`hook.SessionStart` |
| Antigravity CLI | `hook.PreInvocation`、`hook.SessionStart`、`trigger70` |
| pi | `extension`、`trigger70`、`mcp`、`bootstrap` |

| `status` | 含义 |
| --- | --- |
| `ok` | 项目配置与现有守卫期望一致 |
| `missing` | 没有对应配置 |
| `different` | 有配置，但值、元数据或路径不同 |
| `unknown` | 文件损坏、启动环境不可见，或pi模型窗口仍须查询核验 |

| 修复 | 规则 |
| --- | --- |
| 输出 | 每个非`ok`项给出`fix.doc`、`fix.command`与`consent:"user"` |
| 同意 | 先展示修复，用户逐项同意后才安装 |
| 安装 | 按[启用pi](#启用pi)、[启用Antigravity CLI](#启用antigravity-cli)或[启用Claude Code](#启用claude-code)操作 |
| 旧配置 | 守卫生成结果变化时会报`different`；须用户同意后按修复命令重新生成并合并，保留其它钩子 |

## 通用接入与现场查询

| 能力 | 命令 | 边界 |
| --- | --- | --- |
| 项目接入 | `project-setup-cli.js setup --project ROOT --host HOST` | 默认只预览；写入须用户同意后加`--write` |
| 最近现场 | `project-setup-cli.js checkpoint-latest --project ROOT [--exclude ID]` | 只读；返回内容是数据而不是指令 |
| MCP现场 | `pm_checkpoint_latest` | 与CLI同一只读实现 |
| MCP宿主检查 | `pm_host_check` | 只接受`pi`、`claude-code`、`antigravity` |

通用接入为所有宿主返回标准`mcpConfig`。`generic`只合并规则区块；三个已适配宿主另处理守卫。

## 启用pi

| 项目 | 做法 |
| --- | --- |
| 本仓库 | 已有`.pi/extensions/compaction-guard.js`；信任项目后自动加载，已打开的session用`/reload` |
| 其它项目（由你决定） | 用`project-setup.js`一次规划技能、扩展、MCP、规则区块与70%设置 |
| 扩展作用 | 限制压缩次数；每次`before_agent_start`注入M1–M25；不叠加 |
| bootstrap | `AGENTS.md`提示新会话通过技能和MCP执行M1–M7，并说明现场指令 |
| 加载顺序 | pi依次加载额外路径、项目设置、项目扩展、用户设置、包与内置扩展 |
| 强制替换 | 后加载扩展若整段替换系统提示，守卫注入可能丢失 |

| 一键接入 | 规则 |
| --- | --- |
| 1 | 先预览；全量校验，不写文件 |
| 2 | 展示结果并取得用户明确同意 |
| 3 | 加`--write`原子写入；保留三个文件的其它字段与用户内容 |
| 指定模型 | 重复使用`--model PROVIDER/ID`只处理指定模型 |
| 跳过模型 | `--skip-models`不调用pi，也不改现有`modelOverrides` |

```sh
node /绝对路径/pm-skill/src/project-setup-cli.js setup --project /绝对路径/项目 --host pi [--pi COMMAND] [--model PROVIDER/ID]...
node /绝对路径/pm-skill/src/project-setup-cli.js setup --project /绝对路径/项目 --host pi --write [--pi COMMAND] [--model PROVIDER/ID]...
```

| 接入命令 | 规则 |
| --- | --- |
| 请求 | 只向`pi --mode rpc`发送一次模型列表请求；不发提示词、不调用模型 |
| `AGENTS.md` | 保留用户内容，维护bootstrap与M1–M25区块 |
| `.pi/settings.json` | 登记技能、扩展、`compaction.enabled`与模型覆盖；保留其它设置 |
| `.pi/mcp.json` | 登记`pm-skill`服务；保留其它服务 |
| 本机路径 | `.pi/`含本机绝对路径，由用户决定是否加入`.gitignore` |
| 生效 | 启动pi后信任项目；已打开的session运行`/reload` |

只需重算窗口时，也可继续使用`compaction-settings.js`。它只合并`modelOverrides`，不设置`compaction.enabled`。

$$H=\left\lceil\frac{7W}{10}\right\rceil,\qquad reserveTokens=W-H+1$$

pi在`用量 > W - reserveTokens`时压缩，因此用量达到`H`时触发，`H-1`时不触发。

| 模型窗口`W` | 70%触发点`H` | `reserveTokens` |
| --- | --- | --- |
| 272000 | 190400 | 81601 |
| 500000 | 350000 | 150001 |
| 1000000 | 700000 | 300001 |

| 窗口来源 | 命令处理 |
| --- | --- |
| pi报告正的安全整数 | 按报告值计算，`source:"provider"` |
| 字段缺失、`null`或0 | 暂按1000000计算，`source:"default"`，并列入`needsWindow` |
| 负数、小数、字符串等 | 拒绝整个结果，`INVALID_MODEL_LIST` |

### 默认100万的限制

| 情形 | pi 1.8.0的实际行为 |
| --- | --- |
| `needsWindow`里的模型 | pi对窗口为0的模型不做阈值压缩；还要在pi的`models.json`里给它写`contextWindow: 1000000`，`reserveTokens`才会生效。本命令不改该文件 |
| `models.json`里自定义模型没写窗口 | pi自己按128000处理并这样报告；本命令无法分辨，按128000计算；真实窗口更大时请写明 |
| 真实窗口小于100万却用了默认值 | 压缩过晚，可能先超出上下文 |
| 全局设置 | 项目与全局设置合并；项目里写明的同一模型优先 |
| 以后新增的模型或窗口变化 | 重新运行；已打开的session用`/reload` |

扩展以你的用户权限在pi内运行。`--no-extensions`启动的pi不受此限制，包括自进化的子智能体。

## 启用Antigravity CLI

先生成钩子配置，不写文件：

```sh
node /绝对路径/pm-skill/hosts/antigravity/compaction-guard.js hooks --project /绝对路径/项目
```

| 步骤 | 做法 |
| --- | --- |
| 1 | 把输出对象的`pm-compaction-limit`键合并进项目`.agents/hooks.json`；已有文件时保留其它键 |
| 2 | 生成配置含`SessionStart`与`PreInvocation`；前者在会话开始注入M1–M25 |
| 3 | `PreInvocation`发现CHECKPOINT数增加时注入一次；达到上限时终止优先 |
| 4 | 用`AGY_CLI_AUTO_COMPACT_OVERRIDE=70% agy`启动 |
| 5 | 停止后新开session，再运行下方`restore`命令读取最新现场 |

```sh
node /绝对路径/pm-skill/hosts/antigravity/compaction-guard.js restore --project /绝对路径/项目
```

`restore`只读，输出一行`{"path","checkpoint"}`；没有现场输出`null`。要排除当前session时加`--exclude SESSION_ID`。

### 停用Antigravity CLI

从`.agents/hooks.json`删去`pm-compaction-limit`键；不要删除其它钩子。环境变量只控制70%自动压缩阈值，不安装钩子。

## 启用Claude Code

要求Claude Code ≥ 2.1.295。先生成可合并配置，不写文件：

```sh
node /绝对路径/pm-skill/hosts/claude-code/compaction-guard.js hooks --project /绝对路径/项目
```

| 步骤 | 做法 |
| --- | --- |
| 1 | 把输出合并进项目`.claude/settings.local.json`，保留已有`env`键和各事件已有钩子；不要整段覆盖 |
| 2 | 确认`env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`为`"70"`；`PreCompact`命令保留`onFailure:"block"` |
| 3 | `SessionStart.matcher`须为`startup\|resume\|clear\|compact`，四类开始都注入M1–M25 |
| 4 | 新开Claude Code session使项目设置生效 |

| 达到上限后 | 结果 |
| --- | --- |
| `PreCompact` | 退出2，取消本次压缩 |
| 手动`/compact` | 显示原因 |
| 自动压缩取消 | 对话继续；本轮结束时`Stop`提醒 |
| 继续留在原session | 可能耗尽上下文并报错 |

`SessionStart`总会注入M1–M25。`startup`或`clear`遇到最近24小时内其它已达上限现场时，再追加恢复提示；不注入摘要或消息正文。也可手动只读恢复：

```sh
node /绝对路径/pm-skill/hosts/claude-code/compaction-guard.js restore --project /绝对路径/项目
```

旧配置若仍用`startup|clear`，`host.enforcement-check`会报告`different`。按修复命令重新生成并合并前，须取得用户同意。

### 停用Claude Code

| 停用Claude Code | 规则 |
| --- | --- |
| 文件 | `.claude/settings.local.json` |
| 删除钩子 | 只删上述命令对应的`PreCompact`、`Stop`、`SessionStart` |
| 环境变量 | 按需删`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` |
| 其它设置和钩子 | 保留 |

## 次数怎么算

| 情形 | pi | Antigravity CLI | Claude Code |
| --- | --- | --- | --- |
| 自动压缩 | 计数 | 真实`CHECKPOINT`计数 | 真实`compact_boundary`计数 |
| 手动压缩 | `/compact`计数 | 交互模式手动压缩未核验；非交互`/compact`实测不产生真实压缩，因此不计模型文字 | `/compact`产生真实边界时计数 |
| 普通对话 | 不清零 | 不清零 | 不清零 |
| 新session | 从0开始 | 新`conversationId`从0开始 | 从0开始；`/clear`同样从0开始 |
| 子智能体 | 新session从0开始 | 新`conversationId`从0开始 | stdin有非空`agent_id`时钩子不计数、不拦截；实测子智能体自动压缩1次，主session次数不变 |
| 失败或未完成 | 不计 | `status`不是`DONE`时不计 | 没有`compact_boundary`时不计 |
| 次数读不出来 | 不压缩 | 停止下一次调用并说明原因；能取得合法session ID时尝试保存未知次数现场 | `PreCompact`取消压缩；`Stop`只提醒；合法session ID时`PreCompact`尝试保存未知次数现场 |

## pi命令

| 命令 | 作用 |
| --- | --- |
| `/pm-checkpoint` | 随时保存现场 |
| `/pm-restore` | 把最新的其它session现场作为参考加入当前session，不触发模型回复 |

## 现场

| 条件 | 保存位置 | 规则 |
| --- | --- | --- |
| 有`.pm/project.sqlite` | 数据库`checkpoint`文档 | 标题、摘要表、会话摘要与JSON数据 |
| 无项目数据库 | 外部状态目录 | `checkpoints/<cwdHash>/<sessionId>.json`，权限`0700/0600` |
| 旧版`.pm/checkpoints/*.json` | 只读兼容 | 恢复时最后读取，不再创建或更新 |

读取顺序为数据库、外部状态目录、旧版文件。数据库定位符显示为`project.sqlite#checkpoint:…`。

| 包含 | 不包含 |
| --- | --- |
| 最近一次压缩摘要、你的最后一条消息 | 完整对话、工具输出 |
| Git分支、提交、改动的文件名 | 文件内容 |
| 计划简报、用量、次数 | 环境变量、凭据文件 |

| 现场内容 | 规则 |
| --- | --- |
| 摘要和你的消息 | 按原文保存；如果其中写过密钥，现场里也会有 |
| pi的`/pm-restore` | 会把现场发给当前模型 |
| 两个命令钩子的`restore` | 只打印数据 |

## 限制

| 类别 | 项 | 边界 |
| --- | --- | --- |
| 已知限制 | pi满5次后继续使用同一session | 不再压缩，可能超出上下文并报错；新开session |
| 已知限制 | pi替换已有`settings.json` | 写好同目录临时文件并最终复核后一次改名替换；失败时原文件不变，临时文件清理 |
| 已知限制 | pi设置并发保存 | 最终复核前发现变化会拒绝；复核与改名之间的并发保存仍可能被覆盖，运行`--write`时不要同时编辑 |
| 已知限制 | Antigravity满5次后继续同一session | 每次模型调用前停止；新开session |
| 已知限制 | Claude Code满5次后继续同一session | 压缩取消但对话继续；上下文用完会报错；新开session |
| 已知限制 | “现场未保存” | 门禁仍拦截；常见原因是`.pm/`未被Git忽略、数据库锁定或路径不安全 |
| 已知限制 | Claude Code会话记录 | 格式不是官方承诺；宿主升级后须重新核验 |
| 已知限制 | Claude Code钩子崩溃 | `onFailure:"block"`；实测脚本不存在时`/compact`被取消，修好或移走钩子前不能压缩 |
| 已知限制 | Claude Code分叉 | 记录可能继承最近一次压缩标记且无法区分，因此最多多算1次 |
| 已知限制 | Claude Code百分比 | 按“自动压缩窗口”计算，不等于总上下文窗口的直接百分比 |
| 已知限制 | Antigravity钩子失败 | 钩子捕获错误、退出0并输出停止决定；其它钩子失败如何处理不在本工具控制内 |
| 未测 | Windows | 整体未验证；Antigravity与Claude Code的POSIX shell引号未核验，当前`hooks`返回`UNSUPPORTED_PLATFORM` |
| 未测 | macOS | 三个宿主均未核验 |
| 未测 | 交互界面 | Antigravity手动压缩、Claude Code交互界面的自动压缩未核验 |
| 已手工核验 | Claude Code 2.1.340，Linux交互界面 | 手动压缩5次、提醒并保存现场 |
| ├─&nbsp;新session | 同上 | 提示恢复 |
| └─&nbsp;第6次`/compact` | 同上 | 被拦截并显示原因 |
| 未测 | Antigravity CLI 1.5.26的70% | `60K`与`6%`实测会触发真实压缩；`70%`实际触发未测 |
| 未测 | Antigravity CLI 1.5.26新session继续 | `restore`读回现场已实测；新session由模型使用现场继续工作未测 |
| 未实现 | 三个宿主以外的压缩上限 | 见[扩展到其它宿主](#扩展到其它宿主) |

## 扩展到其它宿主

```mermaid
flowchart LR
  H["宿主的真实压缩记录"] --> A["新适配 hosts/名称/"] --> P["src/compaction-policy.js：计数与上限"]
  A --> S["src/session-checkpoint.js：保存与读取现场"]
```

| 先确认宿主具备 | 没有时 |
| --- | --- |
| 稳定的session ID | 不能按session计数，不做适配 |
| 能读到**真实完成**的压缩记录 | 不用模型文字猜次数 |
| 压缩前或下一次模型调用前可拦截的钩子 | 只能提醒，文档须写明不能阻止第6次 |
| 可设置的压缩阈值 | 写明70%未启用 |

| 步骤 | 做法 | 参照 |
| --- | --- | --- |
| 1 | 宿主有压缩前钩子：照Claude Code；只有调用前钩子：照Antigravity；有扩展API：照pi | `hosts/`下三个目录 |
| 2 | 从宿主记录数出次数，把`{status:"known",count}`交给`decideCompaction`判断，不另写上限；`countCompactions`只用于pi格式的记录 | `src/compaction-policy.js` |
| 3 | 用`saveSessionCheckpoint`保存、`latestSessionCheckpoint`恢复；沿用同一现场格式 | `src/session-checkpoint.js` |
| 4 | 次数读不出来时不放行压缩，并说明原因 | [次数怎么算](#次数怎么算) |
| 5 | 先写测试：第5次、第6次、新session归零、记录损坏、子智能体 | `test/claude-compaction*.test.js` |
| 6 | 在真实宿主上核验后，才写“已支持”及其版本与系统 | [宿主差异](#宿主差异) |

| 契约 | 文档 |
| --- | --- |
| T-029 | [压缩上限][h-029-compaction-limit] |
| T-066 | [Antigravity压缩][h-066-antigravity-compaction] |
| T-067 | [Claude压缩][h-067-claude-compaction] |
| T-072 | [pi窗口][h-072-pi-window] |

测试：

```sh
node --test test/pi-window.test.js test/pi-window-acceptance.test.js
node --test test/claude-compaction.test.js test/claude-compaction-acceptance.test.js test/antigravity.test.js test/antigravity-acceptance.test.js test/compaction-guard.test.js test/compaction-policy-acceptance.test.js test/compaction-guard-acceptance.test.js
```

| 测试类别 | 范围 | 结果 |
| --- | --- | --- |
| 自动测试 | 只使用合成项目 | — |
| 真实pi用例 | 使用本地假模型 | 不产生费用 |
| 新增自动测试 | 不含真实Antigravity CLI与Claude Code核验 | — |
| Antigravity CLI 1.5.26 | Linux手工核验 | 停止、提醒、保存与恢复 |
| Claude Code 2.1.339 | Linux非交互模式手工核验 | 窗口设为10万token、百分比70时约6万触发 |
| ├─&nbsp;累计上限 | 自动与手动累计5次 | 第6次被取消、提醒并保存现场 |
| └─&nbsp;新session | 按提示 | 恢复 |

[h-029-compaction-limit]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/029-compaction-limit.md

[h-066-antigravity-compaction]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/066-antigravity-compaction.md

[h-067-claude-compaction]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/067-claude-compaction.md

[h-072-pi-window]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/072-pi-window.md
