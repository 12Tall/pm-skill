# 跨 CLI 旁路需求指令 `/pmp`

```mermaid
flowchart LR
  U["/pmp 需求"] --> C["capture: 写 inputs + 建暂存行"]
  C --> A["analyze: 独立无头模型梳理与冲突检测"]
  A --> S["staged / conflict (不改活动计划)"]
  S --> E{"任务结束或中断?"}
  E -->|无冲突且不碰活动节点| OK["自动 apply 生效"]
  E -->|有冲突或涉及活动节点| CF["暂停并请用户 --confirm-conflicts 确认"]
```

## CLI 与 MCP 能力

| 能力 ID | CLI 命令 | 说明 |
| --- | --- | --- |
| `pmp.capture` | `node src/pmp-cli.js capture --project ROOT (--text TEXT \| --stdin)` | 立即存原话并后台启动独立模型梳理 |
| `pmp.status` | `node src/pmp-cli.js status --project ROOT [--all]` | 查看待梳理与待生效的暂存提案 |
| `pmp.apply` | `node src/pmp-cli.js apply --project ROOT [--id ID] [--confirm-conflicts]` | 任务结束后生效提案；冲突/活动节点须确认 |
| `pmp.discard` | `node src/pmp-cli.js discard --project ROOT --id ID [--reason TEXT]` | 丢弃暂存提案 |

## 四宿主集成

| 宿主 | 接入方式 | 触发与生效时机 |
| --- | --- | --- |
| pi | [pmp-extension.js](../hosts/pi/pmp-extension.js) | `/pmp` 命令；`agent_end` 自动检查生效 |
| Claude Code | [pmp-command.md](../hosts/claude-code/pmp-command.md) | `.claude/commands/pmp.md`；`Stop` 钩子自动检查生效 |
| Codex CLI | [pmp-prompt.md](../hosts/codex/pmp-prompt.md) | `.codex/prompts/pmp.md` 旁路录入；任务结束运行 `pmp-cli.js apply` |
| Antigravity CLI | [pmp-workflow.md](../hosts/antigravity/pmp-workflow.md) | `.agents/workflows/pmp.md`；`SessionStart` 提示待生效提案 |
