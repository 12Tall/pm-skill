# 声明预检CLI

`src/preflight-cli.js`是4个纯数据模块的薄CLI：只读一个你指定的JSON文件，调用既有API，输出其返回值。契约：[T-080][h-080-preflight-cli]。

```mermaid
flowchart LR
  A["参数"] --> B{全部合法?}
  B -->|否| E["stderr错误JSON，退出1"]
  B -->|是| F["读1个JSON文件"]
  F --> C["调用既有API"]
  C --> D{评估条件满足?}
  D -->|是| O0["stdout原结果，退出0"]
  D -->|否| O2["stdout原结果，退出2"]
```

## 用法

```text
node src/preflight-cli.js --help
node src/preflight-cli.js <inventory|handoff|host|expert> --action ACTION --file FILE
```

## 路由与退出码

| 类别 | `--action` | JSON文件内容 | 调用 | 退出0的条件（否则2） |
| --- | --- | --- | --- | --- |
| inventory | `validate` | 清单声明 | `validateEvidenceInventory` | 返回即0 |
| inventory | `assess` | 清单声明 | `assessEvidenceInventory` | `status === "consistent_by_declaration"` |
| handoff | `draft` | Binding | `createHandoffDraft` | 返回即0 |
| handoff | `validate` | 完整交接输入 | `validateHandoffDeclaration` | 返回即0 |
| handoff | `assess` | 完整交接输入 | `assessHandoffDeclaration` | `status === "consistent_by_declaration"` |
| host | `validate` | task envelope | `validateTaskEnvelope` | 返回即0 |
| host | `start` | `{envelope, gate}` | `evaluateStart` | `allowed === true` |
| host | `run` | `{envelope, events}` | `reduceRun` | `status === "completed_verified"`（仍只是声明） |
| host | `conflict` | `{activeEnvelopes, incoming}` | `assessConflict` | `classification === "none"` |
| host | `hold` | observation | `assessHold` | `not_required`或`held_at_boundary` |
| host | `compaction-legacy` | events数组 | `reduceCompaction` | `phase`非`unknown`/`blocked`且`decision`非`unavailable`/`blocked` |
| expert | `validate` | request | `validateExpertRequest` | 返回即0 |
| expert | `digest` | request | `expertRequestDigest` | 返回即0；摘要不是认证；stdout为JSON字符串 |
| expert | `modules` | `{request, catalog}` | `assessExpertModules` | `status === "consistent_by_declaration"` |
| expert | `use` | `{request, decision, environment}` | `evaluateExpertUse` | `status === "eligible_by_declaration"` |

多参数对象必须恰好含所列自有字段，否则退出1。

| 结果 | stdout | stderr | 退出码 |
| --- | --- | --- | --- |
| 帮助、通过结果 | 一行JSON | 空 | 0 |
| 合法但未满足条件 | 原评估结果一行JSON | 空 | 2 |
| 参数、读取、UTF-8、JSON、封套错误 | 空 | `{"error":{"code":"INVALID_ARGUMENT","message":"…"}}` | 1 |
| API的`INVALID_ARGUMENT`/`INVALID_STATE` | 空 | 同code，固定通用message | 1 |
| 其它异常 | 空 | `INTERNAL_ERROR`，固定message | 1 |

错误不含输入正文、路径、堆栈或底层异常详情。

## 输入文件

| 规则 | 值 |
| --- | --- |
| 类型 | 普通文件；拒绝目录、FIFO等非普通文件及最后一级符号链接 |
| 大小 | 最多4 MiB（含）；最多读上限+1字节 |
| 编码 | UTF-8，允许BOM；非法UTF-8拒绝；不支持Markdown围栏 |
| 路径 | 非空白、不含NUL；相对/绝对均可 |
| 校验顺序 | 先检查全部参数与动作，再打开文件 |

## 边界

| 边界 | 说明 |
| --- | --- |
| 只读一份文件 | CLI确实读取你指定的JSON |
| ├─&nbsp;不读取 | JSON中声明的manifest、ready、模块、resource等路径 |
| └─&nbsp;`filesRead:false` | 指未读声明的证据文件 |
| 无动作 | 不写文件或库，不启动子进程，不联网，不调用宿主、模型、Git，不导入pi SDK |
| 声明预检 | 结果只说明声明自洽，`productAccepted:false`等字段原样保留；不是真实执行许可、身份认证或产品验收 |
| `compaction-legacy` | 只重放历史v1 50%纯数据协议；不是当前70%、每session最多5次的压缩控制，见[压缩上限](compaction-limit.md) |
| 与`ux-cli` | 不改`ux-cli.js`；本入口不调用真实专家，也不读UX资料 |
| 非沙箱 | 不宣称父目录别名或系统级权限隔离 |

| 模块说明 | 文档 |
| --- | --- |
| 清单 | [清单](evidence-inventory.md) |
| 交接 | [交接](handoff-declaration.md) |
| 宿主协议 | [宿主协议](host-protocol.md) |
| UX协议 | [UX协议](expert-use.md) |
| 测试 | `test/preflight-cli.test.js` |

[h-080-preflight-cli]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/080-preflight-cli.md
