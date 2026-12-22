# 角色卡：`admin` 维护

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role admin`

## 入口

| 可用 | 入口 |
| --- | --- |
| [零依赖stdio MCP服务](../docs/mcp.md) | `src/mcp-server.js` |
| [备份与恢复](../docs/backup.md) | `src/backup-cli.js` |
| [结构版本升级](../docs/schema-upgrade.md) | `src/schema-upgrade-cli.js` |

## 细节文档

| 当前任务 | 先读 |
| --- | --- |
| 安装、加载、首次操作 | [上手指南](../docs/getting-started.md) |
| 跨CLI项目接入 | [被管理仓库接入](../docs/getting-started.md#让被管理的仓库自动加载)；`host.project-setup`先预览，用户同意后才`--write` |
| 宿主加载技能、注入约定 | 通用接入返回标准`mcpConfig`；按本机[CLI帮助](../docs/cli-reuse.md)登记 |
| 更新或回滚技能目录 | [安装、更新与回滚](../docs/install.md)；提交由用户选定 |
| 检查正式版更新 | [检查更新](../docs/install.md#检查更新)；无法检查时说明原因并继续；更新仍须用户同意 |
| 项目强制约定区块 | [强制约定](../docs/mandatory-rules.md)；`rules.agents-block`先预览，用户同意后才`--write` |
| 项目可选规则 | [项目可选规则](../docs/project-rules.md)；`rules.project-set`逐条确认；`rules.project-block`先预览再经同意写入 |
| 备份或恢复计划数据库 | [备份与恢复](../docs/backup.md)；风险改动前用`backup.create`；`restore --replace`须用户明确同意；绝不手工复制正在使用的`project.sqlite` |
| 检查或升级数据库结构 | [结构版本升级](../docs/schema-upgrade.md)；当前无升级步骤，未来执行须用户明确同意并先关闭其它使用者 |
| 已交付与候选的区别 | [README](../README.md#还不能做什么) |
| 清理项目文件 | [预览并确认](../docs/cleanup.md)后清理 |

## 路径

| 路径 | 含义 |
| --- | --- |
| `<技能目录>` | 已审查提交的干净目录，见[上手指南](../docs/getting-started.md) |
| `--project <根目录>` | 被管理的项目，必须显式指定 |
| └─&nbsp;`<根目录>/.pm/project.sqlite` | 该项目的库，运行配置在同库独立表；先确认Git已忽略`.pm/`，CLI不代改 |
