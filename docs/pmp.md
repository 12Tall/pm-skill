# 跨 CLI 旁路需求指令 `/pmp`

```mermaid
flowchart LR
  U["/pmp 原话"] --> H["宿主提交钩子"]
  H --> C["立即保存原话"]
  C --> A["独立模型：一句摘要 + 待办"]
  A --> S{"安全变更?"}
  S -->|是| P["立即更新计划树"]
  S -->|否| W["暂存并等待确认"]
```

`/pmp` 不经过当前主模型。原话只作为数据传给本机提交程序，绝不拼入 shell。

## 用法与忙时行为

| 宿主 | 用法 | 空闲时 | 主任务忙时 |
| --- | --- | --- | --- |
| pi | `/pmp 需求` | 立即录入 | 立即录入，不进入主模型 |
| Claude Code | `/pmp 需求` | mod 立即录入 | 立即录入，不进入主模型 |
| Codex | `$pmp 需求` | 钩子阻止该轮进入模型 | 下一次工具调用后处理，原文进入上下文但被要求忽略 |
| Antigravity | `/pmp 需求` | 钩子拒绝该轮进入模型 | 本轮结束后录入，不打断当前任务 |

Codex 必须在 `/hooks` 中信任`pmp`提交钩子。未信任时`$pmp`不能保证旁路。

全局安装与项目钩子并存时，同一提示可能并发触发。相同宿主、会话、轮次和原话在10秒内只录入一次。

旧版 Claude Code 不支持 mod，因此没有`/pmp`，需升级。项目自有同名命令或技能时，命令会排队到本轮结束。

## 生效规则

| 阶段 | 行为 |
| --- | --- |
| 捕获 | 写入原话并返回提案编号，后台启动独立模型 |
| 梳理 | 生成一句摘要，并拆成一条或多条计划待办 |
| 安全提案 | 梳理完成后立即应用，不等待主任务结束 |
| 冲突或不安全改动 | 保留为暂存提案，必须由用户确认 |
| 宿主结束 | flush 只处理漏网提案，是兜底而非正常时机 |

安全变更包括新增计划待办、问题、依赖，以及不改状态的节点更新。

## 全局接入

首选独立安装脚本；它会检测四个宿主并注入技能和提交钩子：

```sh
node scripts/setup.js install
node ~/.pm-skill/app/scripts/setup.js status
```

详见[安装、更新与回滚](install.md#首选独立安装脚本)。项目接入可与全局入口并存，防重复机制会避免重复保存。

## 项目接入

```sh
# 预览，不写入
node src/project-setup-cli.js setup --project /path/to/project --host codex

# 核对后写入
node src/project-setup-cli.js setup --project /path/to/project --host codex --write
```

| 宿主 | 项目入口 |
| --- | --- |
| pi | pi 扩展 |
| Claude Code | `.claude/skills/pmp/` mod |
| Codex | `.codex/hooks.json`，并保留 `.agents/skills/pmp/SKILL.md` 退路 |
| Antigravity | `.agents/plugins/pmp/`，并保留 `.agents/skills/pmp/SKILL.md` 退路 |

项目未建档时，命令只提示先初始化，不创建计划库。

本仓库自身不带也不安装项目级提交入口，只用全局正式版，避免开发中的代码写入真实计划库。

## 运维 CLI

| 命令 | 说明 |
| --- | --- |
| `node src/pmp-cli.js status --project ROOT [--all]` | 查看分析、暂存和已应用提案 |
| `node src/pmp-cli.js apply --project ROOT --id ID` | 手工应用指定安全提案 |
| `node src/pmp-cli.js apply --project ROOT --id ID --confirm-conflicts` | 明确确认冲突提案 |
| `node src/pmp-cli.js discard --project ROOT --id ID` | 丢弃提案 |
