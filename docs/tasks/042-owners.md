# T-042：任务负责人（E3切片2）

来源：`IMPR-E3`，`U-ADD-MORE-TASKS-3`。只做负责人；可用工时、费用、资源排期不做。

```mermaid
flowchart LR
  B["apply：owner.set / owner.clear"] --> D[("计划库：节点 → 负责人")] --> Q["owners：每人的任务、点数、没有负责人的任务"]
```

负责人是用户给出的文字标签，不是账号、身份认证、权限或派工；不从来源、actor或Git推断；父级的负责人不传给下级。

## 变更

| op | 字段（封闭，全部必填） |
| --- | --- |
| `owner.set` | `nodeId` `owner` `inputId` |
| `owner.clear` | `nodeId` `inputId` `reason`（非空，≤ 4000，规范化同`workload.revoke`） |

| 规则 | 错误 |
| --- | --- |
| `owner`去掉首尾空白后1–200字符，不含控制字符、换行、双向控制字符；区分大小写，不做其它归并 | `INVALID_ARGUMENT` |
| 节点与输入须存在（同批先前新增的算存在） | `NOT_FOUND` |
| 输入须为`kind=user` | 与`workload.confirm`引用非用户输入时相同 |
| 每个节点至多一个负责人；`owner.set`替换原值；与当前值相同 | `CONFLICT` |
| 清除没有负责人的节点 | `NOT_FOUND` |

任何节点（含父级、已完成、已取消）都可设置。错误时整批回滚，包括首次建表。历史照常记录。

## 存储：`src/owner-store.js`

可选扩展，方式同[T-040](040-dependency-store.md)：基础schema版本不变，没有用到的库不新增表。

| 表 | 列（依次） |
| --- | --- |
| `pm_project_owner_schema` | `id`（=1） `version`（=1） |
| `pm_project_owners` | `node_id`（主键，外键） `owner` `input_id`（外键） `set_revision` |

读写前校验：未知版本→`UNSUPPORTED_SCHEMA_VERSION`；缺表、多表、列不符、行非法、悬空引用、来源不是用户输入→`INVALID_STATE`。备份、检查、恢复同样校验，错误码沿用依赖扩展。

## 查询

`owners --project ROOT [--root ID] [--owner NAME]` → `{revision, rootId, owners, unassigned}`；`ProjectStore.owners({rootId, owner})`相同。

| 字段 | 内容 |
| --- | --- |
| `rootId` | 未给为`null`；不存在→`NOT_FOUND`；范围含该节点及后代 |
| `owners` | `[{owner, nodes, counts, points}]`，按`owner`码点排序；`--owner`精确匹配，无命中为`[]` |
| `nodes` | `[{id,title,parentId,state,inputId}]`，按`id`码点排序 |
| `counts` | `{planned,in_progress,blocked,done,cancelled}`，数节点 |
| `points` | `{total, completed, missing}`：只计直接设了该负责人且未取消的叶子；点数用已确认且有效的；`missing`为缺点数的叶子ID，按码点排序；不给百分比 |
| `unassigned` | 范围内状态不是`done`/`cancelled`且没有负责人的**叶子**，形状同`nodes`但无`inputId`；给了`--owner`时为`[]` |

一次查询是一致的读取快照。没有扩展时`owners`为`[]`，不建表。其它命令输出逐字节不变；`--help`只新增键`owners`。

## 分工与验收

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/owner-store.js` `src/project-store.js` `src/project-validation.js` `src/project-cli.js` `src/project-backup.js` `test/owner-store.test.js` |
| 独立测试 | `test/owner-store-acceptance.test.js` |

验收：上述每行规则与错误；旧库与有工作量、依赖扩展的库写入后其它表不变；并发写`STALE_REVISION`；备份往返；损坏的扩展；`npm test`、`test/evolved/*`、`test/backup*`、`test/html-*`、`test/dependency-store*`全部通过。只用临时合成库。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| 长度 | 按Unicode码点计 |
| `--owner` | 先按同样规则去首尾空白，再精确匹配 |
| `missing`不为空 | `total`与`completed`仍为已知点数之和，不推算缺的部分 |
