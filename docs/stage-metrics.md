# 阶段度量

阶段度量存于用户状态目录的 `usage.sqlite`，不写入项目计划库。

## 命令

| 命令 | 用途 |
| --- | --- |
| `usage-cli.js stage-add --project ROOT --stage S --session-mode M ...` | 新增一条阶段记录 |
| `usage-cli.js stages --project ROOT ...` | 按阶段汇总记录 |
| `--include-runs` | 把同项目的无头派工按 `kind` 并入同名阶段 |
| `--accepted-at ISO` | 提供首次 `delivery.report` 通过时间，计算主指标 |

## 字段

| 字段 | 含义 |
| --- | --- |
| `ts` | 记录时间；写入时自动生成 ISO 时间 |
| `project` | 项目真实路径 |
| `node` | 可选计划节点 ID |
| `stage` | `understand`、`design`、`plan`、`write`、`test`、`review`、`rework`、`conclude`、`confirm`、`manage` |
| `session_mode` | 本阶段使用上下文的方式 |
| `duration_ms` | 阶段总耗时，毫秒 |
| `tool_calls` | 工具调用次数 |
| `input_tokens` | 输入 token 数 |
| `output_tokens` | 输出 token 数 |
| `retries` | 重试次数 |
| `management_ms` | 管理开销，毫秒 |
| `source` | `measured` 为测量值；`reported` 为报告值 |
| `note` | 最多 500 码点的短备注；不允许换行以外的控制字符 |

数值字段可为空。空值表示未知；汇总中的 `unknown` 单列，绝不按零计入 `sum`。

## 会话方式

| 值 | 含义 |
| --- | --- |
| `new` | 新会话或新上下文 |
| `handoff` | 使用指定摘要交接后开始 |
| `continued` | 续用已有历史上下文 |
| `unknown` | 未测得或未报告 |

无头派工每次使用新上下文，因此 `--include-runs` 并入的记录使用 `new`。

## 汇总与主指标

| 输出 | 口径 |
| --- | --- |
| `byStage` | 每阶段的记录数，以及各数值字段的 `sum`、`known`、`unknown` |
| `bySessionMode` | 各会话方式的记录数 |
| `bySource` | 测量值与报告值的记录数 |
| `firstAcceptance` | 项目最早记录到首次验收通过时间的毫秒数 |

`firstAcceptance` 以首次满足同一组强制约束为准。
调用方须用 `--accepted-at` 提供首次 `delivery.report` 通过时间。
未提供或尚未达标时，值为 `null` 并注明“未达标或未提供”。

未达标任务应单列。

## 隐私

| 项 | 规则 |
| --- | --- |
| 保存 | 数字、枚举、项目路径、节点 ID 与短备注 |
| 不保存 | 原始会话、提示全文、模型输出全文 |
| 备注 | 不应放入令牌、密钥、会话原文或无关个人信息 |
| 上传 | 数据库仅在本机用户状态目录，不由本命令上传 |
