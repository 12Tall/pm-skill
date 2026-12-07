# pi压缩次数上限

每个session最多5次压缩；第6次之前保存现场并提醒新开session。

```mermaid
flowchart LR
  A["用量达到70% 或 /compact"] --> B{"已完成 < 5次?"}
  B -->|是| C["压缩，状态栏显示 n/5"]
  B -->|否| D["保存现场"] --> E["取消压缩"] --> F["提醒新开session"]
  F --> G["/new"] --> H["/pm-restore"]
```

## 启用

| 项目 | 做法 |
| --- | --- |
| 本仓库 | 已有`.pi/extensions/compaction-guard.js`；信任项目后自动加载，已打开的session用`/reload` |
| 其它项目（由你决定） | 在该项目`.pi/settings.json`加入`"extensions": ["/绝对路径/pm-skill/hosts/pi/compaction-guard.js"]` |
| 70%触发点 | 由pi设置决定，见[运行配置](runtime-onboarding.md#本仓库开发用-70-压缩设置)；扩展只管次数 |

扩展以你的用户权限在pi内运行。`--no-extensions`启动的pi不受此限制，包括自进化的子智能体。

## 次数怎么算

| 情形 | 次数 |
| --- | --- |
| 自动与`/compact` | 合并累计 |
| 普通对话、`/reload`、`/resume`、重启、`/tree` | 保留 |
| `/new`、`/fork`、`/clone` | 从0开始 |
| 失败或取消的压缩 | 不计 |
| 次数读不出来 | 不压缩，并说明原因 |

## 命令

| 命令 | 作用 |
| --- | --- |
| `/pm-checkpoint` | 随时保存现场 |
| `/pm-restore` | 把最新的其它session现场作为参考加入当前session，不触发模型回复 |

## 现场

`<项目>/.pm/checkpoints/<sessionId>.json`，仅当前用户可读。

| 包含 | 不包含 |
| --- | --- |
| 最近一次压缩摘要、你的最后一条消息 | 完整对话、工具输出 |
| Git分支、提交、改动的文件名 | 文件内容 |
| 计划简报、用量、次数 | 环境变量、凭据文件 |

摘要和你的消息按原文保存：如果其中写过密钥，现场里也会有。`/pm-restore`会把现场发给当前模型。

## 限制

| 现象 | 说明 |
| --- | --- |
| 满5次后继续使用同一session | 不再压缩，可能超出上下文并报错；新开session |
| “现场未保存” | 压缩仍被取消；常见原因是`.pm/`未被Git忽略，或路径是符号链接 |
| Claude Code等其它宿主 | 未提供 |

契约：[T-029](tasks/029-compaction-limit.md)。测试：

```sh
node --test test/compaction-guard.test.js test/compaction-policy-acceptance.test.js test/compaction-guard-acceptance.test.js
```

真实pi用例使用本地假模型，不产生费用。
