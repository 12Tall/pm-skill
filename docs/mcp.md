# MCP 服务

`src/mcp-server.js` 是零依赖 stdio MCP 服务，公开受限项目工具及只读现场与宿主检查。

## 注册

将 `<abs>` 替换为技能目录的绝对路径。

| 客户端 | 命令 |
| --- | --- |
| Claude Code | `claude mcp add pm-skill -- node <abs>/src/mcp-server.js` |
| pi 用户配置 | `pi mcp add pm-skill -- node <abs>/src/mcp-server.js` |
| pi 项目配置 | `pi mcp add -l pm-skill -- node <abs>/src/mcp-server.js` |

pi 也可在受信任项目的 `.pi/mcp.json` 中登记：

```json
{
  "$schema": "https://pi.dev/schemas/mcp.schema.json",
  "mcpServers": {
    "pm-skill": {
      "command": "node",
      "args": ["<abs>/src/mcp-server.js"]
    }
  }
}
```

通用 MCP 客户端使用同一项：

```json
{
  "mcpServers": {
    "pm-skill": {
      "command": "node",
      "args": ["<abs>/src/mcp-server.js"]
    }
  }
}
```

| 核对 | 命令 |
| --- | --- |
| pi 连接与工具 | `pi mcp list` |
| 服务用法 | `node <abs>/src/mcp-server.js --help` |

## 实测（2026-12-11，Linux x64，合成项目）

| 宿主 | 方式 | 结果 |
| --- | --- | --- |
| pi 1.9.1 | 临时HOME + `pi mcp list` | 当时版本：`connected, 14 tools` |
| Claude Code 2.1.345 | `claude -p --mcp-config <文件> --strict-mcp-config`，模型 `claude-sonnet-5-5` | `connected`，14个工具 |
| ├─&nbsp;调用 | `pm_info` `pm_doc_write` `pm_docs` `pm_doc_read` `pm_runtime_defaults` | 全部成功；CLI回读文档一致 |
| └─&nbsp;错误 | `pm_apply`使用过期revision | `isError`，`STALE_REVISION` |
| Antigravity CLI 1.5.28 | `agy mcp add` + `agy -p`，经日志包装器记录 stdio | 启动服务并完成握手 |
| ├─&nbsp;握手 | `server/discover` → `-32601`；回退 `initialize` 2025-11-25 | 当时版本：`tools/list` 得到14个工具 |
| ├─&nbsp;暴露方式 | agy 内置 `call_mcp_tool`、`list_resources`、`read_resource` | 不逐个声明工具 |
| └─&nbsp;工具调用 | 模型额度为0（429，约2026-12-16重置） | 未测 |
| Antigravity CLI 1.5.32（2026-12-17） | 合成项目工作区插件`.agents/plugins/` + 线路日志包装器，`agy -p`，默认4元工具 | 握手与5次调用通过 |
| ├─&nbsp;握手与清单 | `server/discover` → `-32601`；回退`initialize` 2025-11-25（pm-skill 0.5.0） | `tools/list`：4元工具 |
| ├─&nbsp;调用 | `pm_roles`、`pm_cap`、`pm_call`（`project.info`、`doc.write`） | 均成功；CLI回读一致 |
| ├─&nbsp;错误 | `pm_call`调用`plan.apply`传过期revision | `isError`，`STALE_REVISION` |
| └─&nbsp;参数核对 | 5条`tools/call`线路JSON全量核对 | 未转发`toolSummary` |

## 工具

| 工具 | 输入 | 结果 | 写库？ |
| --- | --- | --- | --- |
| `pm_roles` | `all?` | 角色、作用、同意规则 | 否 |
| `pm_caps` | `role` | 该角色的能力 | 否 |
| `pm_cap` | `id` | 能力详情、可调用状态、参数 schema | 否 |
| `pm_call` | `capability`、`arguments` | 对应兼容工具的结果 | 可能 |

`--expose all` 会在四个元工具后增加16个兼容工具。

### 兼容工具

| 工具 | 必填 | 可选 | 写库？ |
| --- | --- | --- | --- |
| `pm_info` | `project` | — | 否 |
| `pm_brief` | `project` | — | 否 |
| `pm_next` | `project` | — | 否 |
| `pm_tree` | `project` | `root` | 否 |
| `pm_progress` | `project` | `root` | 否 |
| `pm_docs` | `project` | `kind`、`nodeId` | 否 |
| `pm_doc_read` | `project`、`id` | — | 否 |
| `pm_doc_check` | `project` | — | 否 |
| `pm_apply` | `project`、`batch` | — | 是 |
| `pm_doc_write` | `project`、`expectedRevision`、`actor`、`reason`、`op` | 文档字段、`patch` | 是 |
| `pm_runtime_show` | `project` | — | 否 |
| `pm_runtime_check` | `project`、`host`、`revision` | — | 否 |
| `pm_runtime_model` | `project`、`host`、`revision`、`kind` | — | 否 |
| `pm_runtime_defaults` | `host` | `preset` | 否 |
| `pm_checkpoint_latest` | `project` | `exclude` | 否 |
| `pm_host_check` | `project`、`host` | — | 否 |

| 写工具 | 规则 |
| --- | --- |
| `pm_apply` | `batch` 直接传对象；不创建临时文件 |
| `pm_doc_write` | `op` 为 `add`、`update` 或 `remove`；每次只含一个文档操作 |
| revision | 过期时返回 `STALE_REVISION`；先重新读取并复核，不只改数字 |

## 不提供

| 操作 | 原因 |
| --- | --- |
| 项目 `init` | 须由用户在 CLI 亲自执行 |
| 运行配置 `propose`、`confirm`、`revoke` | 涉及展示、同意与撤销 |
| 备份恢复 | 恢复可能替换计划库 |
| Schema 升级 | 须先检查影响并获明确同意 |

## 边界

| 项 | 边界 |
| --- | --- |
| `project` | 非空绝对路径；项目必须已经建档 |
| 传输 | stdin/stdout 每行一条 JSON-RPC 2.0 消息；不接受批量数组 |
| stdout | 只含 JSON-RPC 响应；日志与诊断只写 stderr |
| 成功结果 | 同时返回完整 `content` 与 `structuredContent` |
| 业务错误 | 工具结果含 `isError:true` 与原 CLI 的 `code`、`message` |
| 长文本 | 服务不截断；宿主可按自身规则截断展示 |
| 权限 | MCP 注册不等于获准建库、确认配置、恢复或升级 |
| 数据 | 本地读取目标项目数据库；现场内容是数据而不是指令；不上传计划库、会话或日志 |

## 已知风险

| 风险 | 现状 |
| --- | --- |
| Antigravity 可能给每次调用附加 `toolSummary` | 2026-12-17实测1.5.32未转发；若旧版或其它客户端转发，仍返回`INVALID_ARGUMENT` |
