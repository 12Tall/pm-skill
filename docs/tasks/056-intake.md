# T-056：需求收件处置

来源：`E-INBOX`，`U-UX-ADVISOR-FEATURES`。只记录用户输入怎样处置；不另建需求库，不自动建任务，不判断优先级。

```mermaid
flowchart LR
  I["用户输入（已保存）"] --> P[pending 待处理] --> A["accepted 纳入：关联任务"]
  P --> D[deferred 搁置]
  D --> A
  A --> D
```

处置本身不创建节点、不改点数，所以不改变进度分母；只有另外用`node.add`并确认点数才改变。

## 变更

| op | 字段（封闭，全部必填） |
| --- | --- |
| `intake.set` | `requestId` `disposition` `nodeIds` `reason` `inputId` |

| 规则 | 错误 |
| --- | --- |
| `disposition`取`pending` `accepted` `deferred` | `INVALID_ARGUMENT` |
| `nodeIds`：稠密数组，不重复；`accepted`为1–100个，其余必须为空 | `INVALID_ARGUMENT` |
| `reason`：非空，≤ 4000，规范化同`workload.revoke` | `INVALID_ARGUMENT` |
| `requestId` `inputId` `nodeIds`都须存在（同批先前新增的算存在） | `NOT_FOUND` |
| `requestId`与`inputId`都须为`kind=user`；两者可以相同（原话自己就说明了处置） | 与`workload.confirm`引用非用户输入时相同 |
| 每个`requestId`至多一条当前处置；`intake.set`替换原值；`disposition`、节点集合、规范化后的`reason`、`inputId`全部与当前相同 | `CONFLICT` |

节点状态不限；节点后来取消不改变处置，查询会显示其状态。错误时整批回滚，包括首次建表。历史照常记录。

## 存储：`src/intake-store.js`

可选扩展，方式同[T-042](042-owners.md)：基础schema版本不变，没有用到的库不新增表。

| 表 | 列（依次） |
| --- | --- |
| `pm_project_intake_schema` | `id`（=1） `version`（=1） |
| `pm_project_intake` | `request_id`（主键，外键） `disposition` `reason` `input_id`（外键） `set_revision` |
| `pm_project_intake_nodes` | `request_id`（外键到`pm_project_intake`） `node_id`（外键）；两列联合主键 |

读写前校验：未知版本→`UNSUPPORTED_SCHEMA_VERSION`；缺表、多表、列不符、行非法、悬空引用、来源不是用户输入、`accepted`没有节点或其余有节点→`INVALID_STATE`。备份、检查、恢复同样校验，错误码沿用负责人扩展。

## 查询

`intake --project ROOT [--disposition pending|accepted|deferred]` → `{revision, disposition, counts, items, unrecorded}`；`ProjectStore.intake({disposition})`相同。

| 字段 | 内容 |
| --- | --- |
| `disposition` | 未给为`null` |
| `counts` | `{pending, accepted, deferred, unrecorded}`，总是全库数量，不受`--disposition`影响 |
| `items` | `[{requestId, disposition, reason, inputId, setRevision, nodes}]`，按`requestId`码点排序；给了`--disposition`时只含该处置 |
| `nodes` | `[{id, title, state}]`，按`id`码点排序 |
| `unrecorded` | 没有处置记录的`kind=user`输入ID，按码点排序；给了`--disposition`时为`[]`。没有记录 ≠ 待处理 |

不含输入原文；用`input --id`读取。一次查询是一致的读取快照。没有扩展时`items`为`[]`，不建表。其它命令输出逐字节不变；`--help`只新增键`intake`。`src/trace.js`不变。

## 分工与验收

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/intake-store.js` `src/project-store.js` `src/project-validation.js` `src/project-cli.js` `src/project-backup.js` `test/intake-store.test.js` `docs/intake.md` |
| 独立测试 | `test/intake-store-acceptance.test.js` |

`docs/intake.md`：中文，表格和图优先，含可复制的批次例子、查询例子、限制、测试命令。

验收：上述每行规则与错误；处置前后`progress`输出除`revision`外不变；旧库与有工作量、依赖、负责人扩展的库写入后其它表不变；并发写`STALE_REVISION`；备份往返；损坏的扩展；`npm test`、`test/evolved/*`、`test/backup*`、`test/html-*`、`test/dependency-store*`、`test/owner-store*`、`test/trace*`全部通过。只用临时合成库。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `test/owner-store-acceptance.test.js` | 实现方可写，只在帮助命令列表的期望值中加入`intake`；其余断言不变 |
| `reason`的字符 | 含孤立代理项或NUL→`INVALID_ARGUMENT`；按普通TEXT存取，不自造编码。UTF-8与UTF-16的库都要能原样读回，相同处置都返回`CONFLICT` |
| 打开计划库 | 基础结构与全部扩展的校验在同一个读事务中完成 |
