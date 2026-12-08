# pi与Antigravity CLI压缩次数上限

每个session最多5次真实压缩；达到上限后保存现场并提醒新开session。两个宿主共用`<项目>/.pm/checkpoints/<sessionId>.json`。

```mermaid
flowchart LR
  A["真实压缩记录"] --> B{"已完成 < 5次?"}
  B -->|是| C[继续本轮]
  B -->|否| D[保存现场] --> E[停止并提醒新开session]
  E --> F[新session读取现场]
```

## 宿主差异

| 项 | pi | Antigravity CLI |
| --- | --- | --- |
| 实现 | `hosts/pi/compaction-guard.js`扩展 | `hosts/antigravity/compaction-guard.js`命令钩子 |
| 70%触发 | pi项目设置 | 启动时环境变量`AGY_CLI_AUTO_COMPACT_OVERRIDE=70%` |
| 检查时机 | 压缩开始前 | 每次模型调用前的`PreInvocation` |
| 第5次之后 | 第6次压缩被取消 | 第5次压缩所在调用完成；下一次调用前停止，因此不会发生第6次 |
| 计数来源 | pi session里的`compaction`记录 | 当前`conversationId`的JSONL中`CHECKPOINT`且`status:DONE`或无`status` |
| 恢复 | `/pm-restore` | `restore --project DIR [--exclude SESSION_ID]` |

## 启用pi

| 项目 | 做法 |
| --- | --- |
| 本仓库 | 已有`.pi/extensions/compaction-guard.js`；信任项目后自动加载，已打开的session用`/reload` |
| 其它项目（由你决定） | 在该项目`.pi/settings.json`加入`"extensions": ["/绝对路径/pm-skill/hosts/pi/compaction-guard.js"]` |
| 70%触发点 | 由pi设置决定，见[运行配置](runtime-onboarding.md#70压缩适配)；扩展只管次数 |

扩展以你的用户权限在pi内运行。`--no-extensions`启动的pi不受此限制，包括自进化的子智能体。

## 启用Antigravity CLI

先生成钩子配置，不写文件：

```sh
node /绝对路径/pm-skill/hosts/antigravity/compaction-guard.js hooks --project /绝对路径/项目
```

| 步骤 | 做法 |
| --- | --- |
| 1 | 把输出对象的`pm-compaction-limit`键合并进项目`.agents/hooks.json`；已有文件时保留其它键 |
| 2 | 用`AGY_CLI_AUTO_COMPACT_OVERRIDE=70% agy`启动 |
| 3 | 停止后新开session，再运行下方`restore`命令读取最新现场 |

```sh
node /绝对路径/pm-skill/hosts/antigravity/compaction-guard.js restore --project /绝对路径/项目
```

`restore`只读，输出一行`{"path","checkpoint"}`；没有现场输出`null`。要排除当前session时加`--exclude SESSION_ID`。

### 停用Antigravity CLI

从`.agents/hooks.json`删去`pm-compaction-limit`键；不要删除其它钩子。环境变量只控制70%自动压缩阈值，不安装钩子。

## 次数怎么算

| 情形 | pi | Antigravity CLI |
| --- | --- | --- |
| 自动压缩 | 计数 | 真实`CHECKPOINT`计数 |
| 手动压缩 | `/compact`计数 | 交互模式手动压缩未核验；非交互`/compact`实测不产生真实压缩，因此不计模型文字 |
| 普通对话 | 不清零 | 不清零 |
| 新session / 子智能体 | 从0开始 | 新`conversationId`从0开始 |
| 失败或未完成 | 不计 | `status`不是`DONE`时不计 |
| 次数读不出来 | 不压缩 | 停止下一次调用并说明原因；能取得合法session ID时尝试保存未知次数现场 |

## pi命令

| 命令 | 作用 |
| --- | --- |
| `/pm-checkpoint` | 随时保存现场 |
| `/pm-restore` | 把最新的其它session现场作为参考加入当前session，不触发模型回复 |

## 现场

`<项目>/.pm/checkpoints/<sessionId>.json`，目录权限`0700`、文件权限`0600`。

| 包含 | 不包含 |
| --- | --- |
| 最近一次压缩摘要、你的最后一条消息 | 完整对话、工具输出 |
| Git分支、提交、改动的文件名 | 文件内容 |
| 计划简报、用量、次数 | 环境变量、凭据文件 |

摘要和你的消息按原文保存：如果其中写过密钥，现场里也会有。pi的`/pm-restore`会把现场发给当前模型；Antigravity的`restore`只打印数据。

## 限制

| 现象 | 说明 |
| --- | --- |
| pi满5次后继续使用同一session | 不再压缩，可能超出上下文并报错；新开session |
| Antigravity满5次后继续使用同一session | 每次调用模型前都会停止；新开session |
| “现场未保存” | 门禁仍停止；常见原因是`.pm/`未被Git忽略，或路径是符号链接 |
| Antigravity钩子失败 | 钩子捕获错误、退出0并输出停止决定；宿主本身如何处理其它钩子失败不在本工具控制内 |
| Windows | Antigravity的POSIX shell引号未核验，`hooks`返回`UNSUPPORTED_PLATFORM` |
| macOS | 未核验 |
| Antigravity交互模式手动压缩 | 未核验 |
| Antigravity的70% | `60K`与`6%`实测会触发真实压缩；`70%`本身未实测 |
| 其它宿主 | 未实现 |

契约：[T-029](tasks/029-compaction-limit.md)、[T-066](tasks/066-antigravity-compaction.md)。测试：

```sh
node --test test/antigravity.test.js test/compaction-guard.test.js test/compaction-policy-acceptance.test.js test/compaction-guard-acceptance.test.js
```

测试只使用合成项目；真实pi用例使用本地假模型，不产生费用。真实Antigravity CLI核验不在自动测试中；1.5.26在Linux上手工核验过：5次真实压缩后停止、提醒、保存现场，并用`restore`读回。
