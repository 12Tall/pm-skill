# 需求收件处置

只记录“这条用户输入现在怎样处置”；不自动建任务、不判断优先级，也不复制输入原文。

```mermaid
flowchart LR
  I["用户输入已保存"] --> P[pending 待处理]
  P --> A["accepted 纳入：关联任务"]
  P --> D[deferred 搁置]
  D --> A
  A --> D
```

## 边界

| 会做 | 不会做 |
| --- | --- |
| 为一条 `kind=user` 输入保存当前处置 | 新建需求库、自动建任务、判断优先级 |
| `accepted` 显式关联 1–100 个现有节点 | 从文字推断关联节点 |
| 查询已记录和未记录的用户输入 ID | 在列表中返回输入原文 |
| 保存来源用户输入和理由 | 改节点状态、点数或进度分母 |

处置写入会增加项目 `revision`；`progress` 除 `revision` 外不变。要新增任务或确认点数，仍需分别使用 `node.add`、`workload.*`。

## 写入

`apply` 批次中的操作：

```json
{
  "op": "intake.set",
  "requestId": "U-REQUEST-001",
  "disposition": "accepted",
  "nodeIds": ["TASK-001"],
  "reason": "已确认纳入当前计划",
  "inputId": "U-DECISION-001"
}
```

| 字段 | 规则 |
| --- | --- |
| `requestId` | 已存在的 `kind=user` 输入；每个 ID 只有一条当前处置 |
| `disposition` | `pending`、`accepted`、`deferred` |
| `nodeIds` | 稠密、不重复；`accepted` 为 1–100 个，其余必须 `[]` |
| `reason` | 去掉首尾空白后非空，最多 4000 个 JavaScript 字符单元；不得含 NUL 或孤立 UTF-16 代理项 |
| `inputId` | 已存在的 `kind=user` 输入；可与 `requestId` 相同 |

再次对同一 `requestId` 使用 `intake.set` 会替换当前值。若处置、节点集合、规范化理由和 `inputId` 全部相同，则返回 `CONFLICT`。

### 可复制的合成批次

```sh
PROJECT="$(mktemp -d)"
C="$(pwd)/src/project-cli.js"

node "$C" init \
  --project "$PROJECT" \
  --name 'Intake demo' \
  --objective '演示需求收件处置'

cat >"$PROJECT/intake.json" <<'JSON'
{
  "expectedRevision": 1,
  "actor": "docs-example",
  "reason": "保存用户请求并记录当前处置",
  "changes": [
    {
      "op": "input.add",
      "id": "U-REQUEST-001",
      "kind": "user",
      "text": "请增加离线导出功能",
      "source": "synthetic docs example"
    },
    {
      "op": "input.add",
      "id": "U-DECISION-001",
      "kind": "user",
      "text": "把它纳入 TASK-EXPORT",
      "source": "synthetic docs example"
    },
    {
      "op": "node.add",
      "id": "TASK-EXPORT",
      "title": "实现离线导出"
    },
    {
      "op": "intake.set",
      "requestId": "U-REQUEST-001",
      "disposition": "accepted",
      "nodeIds": ["TASK-EXPORT"],
      "reason": "用户确认纳入当前计划",
      "inputId": "U-DECISION-001"
    }
  ]
}
JSON

node "$C" apply --project "$PROJECT" --file "$PROJECT/intake.json"
```

同批引用只认前面已经新增的输入和节点；任何错误都会回滚整批，包括第一次创建收件扩展表。

## 查询

```sh
node "$C" intake --project "$PROJECT"
node "$C" intake --project "$PROJECT" --disposition accepted
node "$C" input --project "$PROJECT" --id U-REQUEST-001
rm -rf "$PROJECT"
```

JavaScript API：

```js
const all = store.intake();
const accepted = store.intake({ disposition: "accepted" });
```

### 输出

```json
{
  "revision": 2,
  "disposition": null,
  "counts": {
    "pending": 0,
    "accepted": 1,
    "deferred": 0,
    "unrecorded": 1
  },
  "items": [
    {
      "requestId": "U-REQUEST-001",
      "disposition": "accepted",
      "reason": "用户确认纳入当前计划",
      "inputId": "U-DECISION-001",
      "setRevision": 2,
      "nodes": [
        {
          "id": "TASK-EXPORT",
          "title": "实现离线导出",
          "state": "planned"
        }
      ]
    }
  ],
  "unrecorded": ["U-DECISION-001"]
}
```

| 字段 | 含义 |
| --- | --- |
| `disposition` | 未筛选为 `null`；筛选时为给定值 |
| `counts` | 始终是全库的三种处置数和未记录数，不受筛选影响 |
| `items` | 按 `requestId` 码点排序；节点按 `id` 码点排序 |
| `unrecorded` | 尚无处置记录的全部 `kind=user` 输入 ID；筛选时固定 `[]` |
| `nodes.state` | 查询时的当前节点状态；节点后来取消也不会删除处置 |

“没有记录”不等于 `pending`。例子中的 `U-DECISION-001` 只是处置来源，自己尚无处置，所以列在 `unrecorded`。

## 错误与存储

| 情形 | 错误 |
| --- | --- |
| 字段、处置值、节点数组或理由不合规 | `INVALID_ARGUMENT` |
| 输入或节点不存在 | `NOT_FOUND` |
| `requestId` 或 `inputId` 不是用户输入 | `INVALID_STATE` |
| 与当前处置完全相同 | `CONFLICT` |
| 并发写使用旧 revision | `STALE_REVISION` |
| 收件扩展版本未知 | `UNSUPPORTED_SCHEMA_VERSION` |
| 扩展缺表、多表、列或行损坏 | `INVALID_STATE`；备份检查为 `INVALID_BACKUP` |

```mermaid
flowchart LR
  Q["首次成功 intake.set"] --> S["创建 intake v1 三张表"]
  N["从未使用"] --> X["不创建扩展表"]
  S --> B["backup / check / restore 一并校验"]
```

基础项目 schema 版本保持不变。`reason` 按普通 SQLite `TEXT` 存取，UTF-8、UTF-16LE、UTF-16BE 数据库行为一致；一次查询使用同一读取快照。

## 限制

| 项 | 限制 |
| --- | --- |
| 历史 | 只保存每次批次；查询返回当前处置，不提供处置时间线 |
| 原文 | `intake` 不返回；用 `input --id` 单独读取 |
| 节点 | 必须已存在；不自动创建、修改状态或分配点数 |
| 自动化 | 不自动分类、排序、派工、调用模型或联网 |
| 删除 | 没有“删除处置”；可改为 `pending` 或 `deferred` |

## 测试

```sh
node --test test/intake-store.test.js
npm test
node --test test/evolved/*.test.js
node --test test/backup*.test.js test/html-*.test.js
node --test test/dependency-store*.test.js test/owner-store*.test.js test/trace*.test.js
```

独立验收文件由测试方提供；收到后再运行：

```sh
node --test test/intake-store-acceptance.test.js
```
