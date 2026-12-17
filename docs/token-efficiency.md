# 降 Token 与高准确规范

本规范约束既有及未来能力，目标是在不同 LLM 上减少静态上下文、往返与重试，同时保留准确性。

## 六条强制设计规范

| 编号 | 规范 | 门禁或做法 |
| --- | --- | --- |
| 1 | 静态上下文预算只降不升 | 完整暴露 M1–M25；预算文件受 `test/token-budget.test.js` 棘轮约束。 |
| 2 | MCP 默认只暴露元工具 | 默认最多 4 个：`pm_roles`、`pm_caps`、`pm_cap`、`pm_call`。 |
| 3 | 多步只读流程单次聚合 | 在 JavaScript 层聚合，避免 LLM 串行往返；不增加无收益的状态缓存。 |
| 4 | 默认输出高信噪比 | 活动项、摘要与计数优先；历史全量或长日志须显式请求，或落盘后返回路径。 |
| 5 | 校验报错必须可行动 | 参数、枚举或批次字段错误直接给出 `allowed` 或必填键，减少猜测与重试。 |
| 6 | 角色卡分层按需加载 | 角色卡只保留决策表；长流程与示例下沉 `docs/`，由能力的 `doc` 指向。 |

规范 1 覆盖 `SKILL.md`、`roles/*.md`、`src/bootstrap-block.js` 与 `src/mandatory-rules.js`。

MCP `instructions` 与默认 `tools/list` 也受约束。M1–M25 不得因压缩预算而隐藏或删减。

新增能力必须登记在 `src/capabilities.js`。禁止把单能力 schema 平铺到默认 `tools/list`；
只有兼容模式可显式暴露旧工具。

## 基线格式

| 字段 | 含义 |
| --- | --- |
| `files` | 受控静态文件的 LF 归一化 UTF-8 字节数；包含全部 `roles/*.md`。 |
| `mcp.instructionsBytes` | `initialize.result.instructions` 的 LF 归一化 UTF-8 字节数。 |
| `mcp.toolsListBytes` | `JSON.stringify(tools)` 的 LF 归一化 UTF-8 字节数。 |
| `mcp.maxMetaTools` | 默认 MCP 可暴露的元工具上限，固定为 4。 |
| `capabilities.maxSummaryCodePoints` | 能力与角色摘要的 Unicode 码点上限，固定为 120。 |
| `newRoleMaxBytes` | 新增角色卡的首次登记上限，默认 4096 字节。 |

## 度量与维护

| 项 | 规则 |
| --- | --- |
| 换行 | 读取文本后先执行 `.replaceAll("\r\n", "\n")`，再度量。 |
| 字节 | 使用 `Buffer.byteLength(text, "utf8")`；Windows CRLF 与 Linux LF 结果一致。 |
| 棘轮 | 当前值大于基线时报超限；小于基线时也失败，并要求同步下调基线。 |
| 角色卡 | 新增 `roles/*.md` 必须写入基线，且首次 LF 归一化字节数不得超过 4096。 |
| 更新 | 只按实测值降低基线，不得用提高基线绕过设计优化。 |

## 启动与原话录入

| 入口 | 使用方法 |
| --- | --- |
| CLI | 从已审查的技能目录执行下列命令，项目根目录显式传入 |
| MCP | 用 `pm_cap` 查参数，再用 `pm_call` 传 `capability` 和 `arguments` |
| 兼容 | 旧版无聚合入口时，按 [M1–M7](../SKILL.md) 分步执行 |

```sh
node src/session-boot-cli.js boot --project "$PROJECT" --host pi
node src/project-cli.js capture --project "$PROJECT" --label question --stdin
```

### session.boot

| 返回项 | 宿主后续动作 |
| --- | --- |
| `project` | 核实项目、版本、活动节点与待答问题。未建档时经同意才初始化 |
| `runtime` | `needsOnboarding` 为真时按[首次配置](runtime-onboarding.md)处理。派工前仍需 `runtime.check` |
| `progress` | 原样展示 `markdown`，失败时说明原因 |
| `update` | 每次实时检查，发现新版询问用户。显式跳过或检查失败时说明未核实 |
| `issueIntake` | `enabled` 时按[收件流程](git/issue-intake.md)读取开放 Issue 并执行 `git.issue-intake`。启动查询仅核对本地配置 |
| `hostCheck` | 对缺失项逐项请求同意。未指定宿主时跳过，不能据此声称已验证 |
| `actionsRequired` | 待处理提示。配置、安装、写入等操作仍按原授权规则执行 |

| CLI | MCP | 取值 |
| --- | --- | --- |
| `--project` | `project` | 项目根目录，MCP 用绝对路径 |
| `--host` | `host` | `pi`、`claude-code`、`antigravity`，按实际宿主选择 |
| `--skill` | `skill` | 检查更新的技能目录，MCP 用绝对路径 |
| `--timeout` | `timeout` | 更新检查超时秒数，1 至 120，默认 5 |
| `--skip-update-check` | `skipUpdateCheck` | 显式跳过本次更新检查，默认关闭，无缓存 |

### input.capture

| 参数 | 契约 |
| --- | --- |
| `project`、`label` | 必填。标签见[用户输入标签](labels.md) |
| `text` | MCP 直接传原话。CLI 在 `--text TEXT` 与 `--stdin` 中选一，保留换行 |
| `id` | 可指定稳定 ID。省略时生成新 ID，重复指定会整笔回滚 |
| `source`、`by` | 默认 `direct:user`、`agent`。仅用户本人明确指定标签时用 `user`，标签依据为本条原话 |
| `actor`、`reason` | 可选，写入审计历史 |
| 返回 | 仅 `id`、`revision`、`label`。来源与标注者从原话、标签和历史回读 |

单条用户输入在同一写事务内读取最新版本并执行 `input.add` 与 `label.set`。其它计划批次仍须传刚读取的 `expectedRevision`。
