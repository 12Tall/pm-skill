# 用户输入标签

标签只描述已保存用户输入的当前类型，不改写原话，也不替代收件处置或计划节点。

| 标签 | 含义 |
| --- | --- |
| `feature` | 功能请求 |
| `bug` | 缺陷报告 |
| `docs` | 文档请求 |
| `question` | 用户问题 |
| `other` | 其它输入 |

## 写入

`label.set` 是 `plan.apply` 批次操作；没有单独写命令。

代理保存用户输入时，在同一批次设置标签：

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存用户原话并设置标签",
  "changes": [
    {
      "op": "input.add",
      "id": "U-LABEL-001",
      "kind": "user",
      "text": "请增加合成导出功能",
      "source": "synthetic docs example"
    },
    {
      "op": "label.set",
      "inputId": "U-LABEL-001",
      "label": "feature",
      "by": "agent"
    }
  ]
}
```

用户可随时纠正。纠正原话先保存为另一条用户输入，再引用它：

```json
{
  "op": "label.set",
  "inputId": "U-LABEL-001",
  "label": "bug",
  "by": "user",
  "sourceInputId": "U-LABEL-CORRECTION-001"
}
```

| 字段 | 规则 |
| --- | --- |
| `inputId` | 已存在的 `kind=user` 输入；可由同批较早的 `input.add` 建立 |
| `label` | `feature`、`bug`、`docs`、`question`、`other` |
| `by` | `agent` 或 `user` |
| `sourceInputId` | `by=user` 时必填；否则禁止；必须引用用户纠正原话 |
| 其它键 | 禁止；字段集合严格校验 |

| 行为 | 规则 |
| --- | --- |
| 当前值 | 每条输入只有一个；后续 `label.set` 替换当前值 |
| 历史 | 每次操作随成功批次保存在 history |
| 原话 | 输入文本及其它表不修改 |
| 引用顺序 | 同批引用只认前面已新增的输入 |
| 失败 | 任一操作失败时整批回滚，包括首次建表 |
| 回填 | 只标记新输入；不迁移旧输入 |

## 查询

```sh
node src/project-cli.js labels --project /path/to/project
node src/project-cli.js labels --project /path/to/project --label bug
node src/project-cli.js labels --project /path/to/project --by user
```

JavaScript API：

```js
const all = store.labels();
const correctedBugs = store.labels({ label: "bug", by: "user" });
```

输出为一行 JSON：

```json
{
  "projectId": "00000000-0000-4000-8000-000000000001",
  "revision": 3,
  "filters": { "label": "bug", "by": "user" },
  "counts": {
    "feature": 0,
    "bug": 1,
    "docs": 0,
    "question": 0,
    "other": 0
  },
  "items": [
    {
      "inputId": "U-LABEL-001",
      "label": "bug",
      "by": "user",
      "sourceInputId": "U-LABEL-CORRECTION-001",
      "revision": 3
    }
  ]
}
```

| 字段 | 规则 |
| --- | --- |
| `filters` | 未指定的筛选值为 `null` |
| `counts` | 五种标签的全库计数，不受筛选影响 |
| `items` | 按 `inputId` 的 SQLite `BINARY` 顺序排列 |
| `sourceInputId` | 代理设置时为 `null`；用户设置时为纠正输入 ID |
| 无扩展 | 返回空 `items` 和全零 `counts`；读取不建表 |

## 存储、备份与错误

```mermaid
flowchart LR
  W["首次成功 label.set"] --> E["创建 label v1 两张表"]
  R["只读 labels"] --> N["不创建扩展"]
  E --> B["backup / check / restore 校验并保留"]
```

| 情形 | 错误 |
| --- | --- |
| 字段、标签或设置者无效 | `INVALID_ARGUMENT` |
| 引用输入不存在 | `NOT_FOUND` |
| 目标或纠正来源不是用户输入 | `INVALID_STATE` |
| 扩展缺表、多表、列或行损坏 | `INVALID_STATE`；备份检查为 `INVALID_BACKUP` |
| 扩展版本未知（不是当前支持的整数1，与收件扩展相同） | `UNSUPPORTED_SCHEMA_VERSION` |
| 旧 revision 写入 | `STALE_REVISION` |

表名使用保留前缀 `pm_project_label_`。基础项目 schema 版本不变；旧输入不会自动回填。
