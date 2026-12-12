# 本机监视

| 部分 | 来源 | 命令 |
| --- | --- | --- |
| MCP 调用记录 | 用户状态目录 `usage.sqlite` | `usage-cli.js summary` / `calls` |
| 对话记录 | 本机 Claude Code 与 pi 会话文件（只读） | `monitor-cli.js conversations` |

## MCP 调用记录

### 记录内容

| 项 | 内容 |
| --- | --- |
| 范围 | 每次 `tools/call`；不记录 `initialize`、`tools/list`、`ping` |
| 摘要 | 时间、客户端、工具、能力、项目、成功状态、错误码、耗时 |
| 参数 | 参数经脱敏后截断到 2048 字节 |
| 结果 | 文本结果或 RPC 错误消息经脱敏后截断到 2048 字节 |
| 影响 | 记录失败不会改变工具结果；本进程停用记录并向 stderr 警告一次 |

### 存储位置

| 项 | 内容 |
| --- | --- |
| 文件 | 用户状态目录中的 `usage.sqlite` |
| 项目 | 数据库位于项目外，不写入目标项目 |
| 权限 | POSIX 上数据库文件模式为 `0600` |
| 保留 | 每 1000 次写入检查一次，仅保留最新 100000 条 |

### 脱敏边界

| 项 | 内容 |
| --- | --- |
| 已覆盖 | 常见令牌、认证头、私钥块、密码与密钥字段 |
| 限制 | 脱敏是尽力过滤，不保证识别全部秘密；调用方仍不应传入无关敏感数据 |
| 截断 | 按 UTF-8 字节截断，不拆分多字节字符 |

### 停用

| 环境变量 | 效果 |
| --- | --- |
| `PM_SKILL_USAGE_LOG=0` | 不创建或写入 MCP 调用数据库 |

### 命令

| 命令 | 输出 |
| --- | --- |
| `node src/usage-cli.js summary` | 总数、成功与失败、工具、项目、客户端汇总 |
| `node src/usage-cli.js calls [--limit N] [--project PATH] [--tool NAME]` | 最近调用，按新到旧输出 JSON |

## 对话记录

### 来源

| 宿主 | 默认目录 | 环境变量 | 文件范围 |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects/` | `PM_SKILL_CLAUDE_PROJECTS` | `*/*.jsonl` |
| pi | `~/.pi/agent/sessions/` | `PM_SKILL_PI_SESSIONS` | `*/*.jsonl` |

环境变量仅在值为绝对路径时生效。目录不存在时返回空结果。

### 识别

| 类型 | Claude Code | pi |
| --- | --- | --- |
| `mcp` | 工具名以`mcp__pm-skill__`开头 | 非`bash`、`read`工具名含`pm-skill`或`pm_skill` |
| `skill` | `Skill`的`input.skill`为`pm-skill` | `read`路径以`pm-skill/SKILL.md`结尾 |
| `cli` | `Bash`命令含技能的`src/`、`scripts/`或`hosts/`路径 | `bash`命令含相同路径 |

### 脱敏与限制

| 项 | 规则 |
| --- | --- |
| 文本 | 用户文本、调用输入与结果使用统一密钥脱敏规则 |
| 长度 | 每个文本字段最多2048字节，截断时含省略号 |
| 文件 | 默认拒绝超过50 MiB的文件，并报告为`oversized` |
| 链接 | 根目录及其上级可为符号链接；根目录以下不跟随符号链接文件或目录 |

### 只读

扫描按行读取本机会话文件，不写入、重命名或锁定文件，也不上传内容。

## 网页预览

| 状态 | 说明 |
| --- | --- |
| 待T-102b | 本机网页预览：`monitor-cli.js serve` |
