# T-029：pi每session最多5次压缩

| 来源 | 内容 |
| --- | --- |
| `U-COMPACTION-70-MAX5-REQUEST` | 阈值70%；不超过5次；超过则提醒新开session并保存现场 |
| `U-COMPACTION-COUNT-SCOPE-ANSWER` | 自动+手动合并累计；普通对话不清零；新session归零 |

```mermaid
flowchart TD
  B["session_before_compact<br/>manual / threshold / overflow"] --> C{"本session已完成次数 < 5?"}
  C -->|是| G[放行] --> K["session_compact：次数+1，显示 n/5"]
  C -->|否| S[保存现场并回读] --> X["取消本次压缩"] --> N["提醒新开session"]
  N --> R["新session：/pm-restore 载入现场"]
```

## 计数

$$n = |\text{session内compaction条目}| - \text{baseline}$$

| 情形 | 规则 |
| --- | --- |
| 数据来源 | `sessionManager.getEntries()`中`type=compaction`，含`/tree`离开的分支；不另存计数器 |
| 失败、取消 | 没有条目，不计 |
| `/reload`、`/resume`、重启 | 同一session，次数保留 |
| `/new` | 0 |
| `/fork`、`/clone` | 新session：以复制来的条目数为baseline，从0开始；baseline按sessionId用`appendEntry`保存 |
| 条目不可读 | 次数未知：不放行，提醒原因 |

## 到达上限

| 步骤 | 规则 |
| --- | --- |
| 时机 | 第6次开始之前；不先压缩再提醒 |
| 现场 | `<cwd>/.pm/checkpoints/<sessionId>.json`，目录0700、文件0600，先写临时文件再改名，写后回读核对 |
| 内容 | 版本、sessionId、session文件路径、时间、次数、触发原因、用量、最近一次压缩摘要、最近一条用户消息、Git分支/HEAD/改动文件名、计划简报（有库时） |
| 不含 | 完整对话、工具输出、环境变量、凭据、文件内容 |
| `.pm/`未被Git忽略 | 不写入，提醒原因 |
| 保存失败 | 仍取消压缩；明确提醒“现场未保存” |
| 重复触发 | 更新同一文件；同一session只弹一次提醒，状态栏持续显示 |
| 无界面模式 | 取消并保存；不弹窗 |
| 不做 | 自动新建session、终止运行中的任务、修改pi全局设置 |

## 恢复

| 命令 | 效果 |
| --- | --- |
| `/pm-checkpoint` | 随时保存现场，显示路径 |
| `/pm-restore` | 取最新有效现场，作为参考内容加入当前session；标明是历史数据，不是指令 |
| 新session启动且有现场 | 只提示可用`/pm-restore`，不自动载入 |

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/compaction-policy.js` | 纯逻辑：计数、判定、现场的生成与校验；不import pi |
| `hosts/pi/compaction-guard.js` | pi扩展，JavaScript |
| `.pi/extensions/compaction-guard.js` | 本仓库启用入口 |
| `test/compaction-*.test.js` | 自测与独立验收：合成事件 + 真实pi进程 |

## 接口

| `src/compaction-policy.js`导出 | 行为 |
| --- | --- |
| `MAX_COMPACTIONS` | `5` |
| `countCompactions(entries, sessionId)` | 返回`{status:"known",count}`或`{status:"unknown",reason}`；baseline取该sessionId的`pm-compaction-baseline`自定义条目，`data={sessionId,baseline}`；无则0 |
| `decideCompaction(countResult)` | `{action:"allow",count}`；`{action:"deny",reason:"limit"\|"unknown",count}`（未知时count为null） |
| `createCheckpoint(input)` / `validateCheckpoint(value)` | 封闭v1数据，`contract:"pm.session-checkpoint"`、`version:1`；字段`sessionId sessionFile createdAt compactions reason usage summary lastUserMessage git plan`；无值用null；摘要≤32000字符、用户消息≤4000字符、改动文件≤200个；非法抛`INVALID_ARGUMENT` |

| `hosts/pi/compaction-guard.js` | 行为 |
| --- | --- |
| 默认导出 | `(pi) => void`；只用Node内置模块与`src/compaction-policy.js` |
| 子进程 | 仅用参数数组调用git与本技能的`src/project-cli.js brief`，有超时；失败则该字段为null |
| `.pm/checkpoints`或文件是符号链接 | 拒绝写入与读取 |
| 没有`.pm/`目录 | `git check-ignore`确认已忽略后才创建；不是Git仓库则允许 |
| `/pm-restore` | 不恢复本session自己的现场；用`pi.sendMessage`加入，不触发模型回复 |

## 分工与验收

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/compaction-policy.js` `hosts/pi/compaction-guard.js` `.pi/extensions/compaction-guard.js` `test/compaction-guard.test.js` |
| 独立测试 | `test/compaction-policy-acceptance.test.js` `test/compaction-guard-acceptance.test.js` |

真实pi验收不调用付费模型：用pi的SDK/RPC模式加本地假provider，连续压缩6次；前5次有compaction条目，第6次没有且现场可回读。无法做到时如实说明，不用合成事件冒充。`npm test`固定清单不变。

## 复核后的澄清（与上文冲突时以本节为准）

$$\text{baseline} = |\{\text{compaction条目}: \text{entry.timestamp} < \text{header.timestamp}\}|$$

| 项 | 规则 |
| --- | --- |
| 何时补baseline | 任何`session_start`，只要header有`parentSession`且本sessionId尚无baseline条目 |
| 本session自己的压缩 | 永不计入baseline；重启、resume、reload都不清零 |
| 时间戳缺失或无效 | `reason=fork`时刚复制完，全部计为继承；其它情形次数未知 |
| 提醒文字 | 另说明：继续使用本session可能超出上下文并报错 |
| 自动触发实证 | 真实pi进程 + 本地假provider，窗口272000、使用本仓库`.pi/settings.json`的reserveTokens：用量190399不压缩，190400自动压缩且`reason=threshold`；满5次后自动触发也被取消 |
