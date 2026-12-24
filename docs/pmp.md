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
| Claude Code | [pmp 技能](../hosts/pmp/SKILL.md) | `/pmp 需求`；装好项目钩子后 `Stop` 检查生效 |
| Codex CLI | [pmp 技能](../hosts/pmp/SKILL.md) | `$pmp 需求`；0.179.0 不识别 `/pmp` 和 `/prompts:pmp` |
| Antigravity CLI | [pmp 技能](../hosts/pmp/SKILL.md) | `/pmp 需求`；装好项目钩子后 `SessionStart` 提示待生效提案 |

按[安装说明](install.md)自动登记。升级后重开会话，已有全局主技能链接可再次运行对应宿主的安装命令。

| 边界 | 说明 |
| --- | --- |
| 处理方式 | pi 直接处理扩展命令。其余三端由宿主模型读取技能并调用 CLI，忙时取决于宿主如何排队 |
| 共用项目 | 四端指向同一项目根目录。用 `status` 核对编号，处理单条时给 `apply` 传 `--id` |
| 后台分析 | 需已确认的无头模型。若分析失败，先查 `status`，勿重复录入原话 |

## 在 pi 中启用

| 场景 | 操作 |
| --- | --- |
| 安装包或本仓库 | `pi install` 读取包清单，本仓库另有 `.pi/extensions/pmp.js` 供开发时自动发现 |
| 其他项目（含旧版升级） | 在技能目录执行下列命令；预览包括规则、MCP 和压缩设置，不只安装 `/pmp` |
| 核对预览 | `commands` 含 `/pmp`；`files.piSettings.content.extensions` 保留旧项并追加 `pmp-extension.js` |
| 生效 | 仅信任已核实的项目。已打开的会话执行 `/reload` 或重启 pi |
| 验证 | 单独输入 `/pmp`，应提示 `用法：/pmp <需求内容>`，不调用模型 |

```bash
# 只预览，不写入
node hosts/pi/project-setup.js --project /path/to/project --skip-models

# 确认预览内容和绝对路径后再授权写入
node hosts/pi/project-setup.js --project /path/to/project --skip-models --write
```

| 输入 `/pmp <需求原话>` 后 | 结果 |
| --- | --- |
| 录入成功 | pi 显示编号，独立模型在后台梳理；当前模型不接收这条提示 |
| 任务结束 | `agent_end` 检查暂存提案，按上图处理冲突 |
| 任务结束时仍在分析 | 用 `pmp.status` 查看状态，分析完成后可用 `pmp.apply` 生效 |
