# 问题 / 风险台账

```mermaid
flowchart LR
  U["真实来源：用户原话 / 工具观察"] --> I["input.add"] --> L["ledger.add"]
  L --> Q["record / records"]
  L --> T["可选：关联0..100个计划节点"]
  L --> C["ledger.close：结论 + 依据"]
  T -.->|不自动| C
```

| 记录什么 | `kind` | 判断 |
| --- | --- | --- |
| 已经发生、需要澄清或处理的障碍 | `issue` | 当前事实或当前问题 |
| 尚未发生、但可能影响目标的情况 | `risk` | 未来不确定性 |
| 要做的工作 | 不登记为台账类型 | 建计划节点；可再与台账关联 |

## 每轮顺序

```text
用户提出问题/风险 → 先保存原话 input.add → ledger.add → 按需关联任务 → 查询/更新 → 有真实结论与依据后关闭
```

| 必须 | 禁止 |
| --- | --- |
| `inputId`指向真实保存的来源；用户原话用`kind=user`，工具结果用`kind=observation` | 为了登记或关闭而编造来源、结论、依据 |
| 关闭时显式填写非空`conclusion`与`evidence` | 因任务完成而自动关闭 |
| 没有处理任务时允许`nodeIds: []` | 为满足关联而虚构任务 |
| 任务与台账分别维护 | 关闭台账时自动完成、取消或改动任务 |

> 代码只验证字段、引用和状态；不证明自然语言内容真实。智能体必须核对来源，不能自行补写关闭结论或依据。

## 写入

所有操作都放入项目`apply`批次，与输入、事实、问题、计划、工作量、依赖、负责人和收件处置共用一次revision、一次审计和一个事务。

```js
{ op: "ledger.add", id, kind, title, inputId, description, nodeIds }
{ op: "ledger.update", id, inputId, patch: { title, description, nodeIds } }
{ op: "ledger.close", id, inputId, conclusion, evidence }
```

| 操作 | 规则 |
| --- | --- |
| `ledger.add` | `description`省略为`""`；`nodeIds`省略为`[]` |
| `ledger.update` | 仅开放记录；`nodeIds`是完整替换，`[]`清空；不能改`kind`、ID或初始来源 |
| `ledger.close` | 仅开放记录；结论与依据各1..4000字符 |
| 同批顺序 | 可`add → update → close`；最终值按操作顺序决定 |
| 任一失败 | 首次建表、全部操作、revision和history一起回滚 |

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存原话并登记风险",
  "changes": [
    {
      "op": "input.add",
      "id": "U-RISK-001",
      "kind": "user",
      "text": "<用户真实原话>",
      "source": "<可追溯位置>"
    },
    {
      "op": "ledger.add",
      "id": "RISK-001",
      "kind": "risk",
      "title": "<忠实标题>",
      "inputId": "U-RISK-001",
      "nodeIds": []
    }
  ]
}
```

```sh
node src/project-cli.js apply --project /path/to/project --file /path/to/change.json
```

## 查询

```sh
node src/project-cli.js record  --project /path/to/project --id RISK-001
node src/project-cli.js records --project /path/to/project
node src/project-cli.js records --project /path/to/project --kind risk --state open --after RISK-001 --limit 20
```

| 查询 | 输出 |
| --- | --- |
| `record(id)` | 单条完整记录；`nodeIds`按BINARY顺序；不存在为`NOT_FOUND` |
| `records(options)` | `kind/state`过滤、ID游标、1..50条；返回读取时项目revision与`nextAfterId` |
| 跨页 | 不锁定同一快照；客户端应核对revision |

## 关闭后

```mermaid
stateDiagram-v2
  [*] --> open: ledger.add
  open --> open: ledger.update
  open --> closed: ledger.close\nconclusion + evidence
  closed --> closed: 只读
```

当前版本不提供重开、删除、改变类型、风险评级、提醒、自动转问题、负责人、工期、自动建任务或调度。

## 与计划和进度的关系

| 台账 | 计划节点 |
| --- | --- |
| 是独立实体；ID命名空间独立 | 是正式工作项 |
| 可关联父节点、叶子、完成或取消节点 | 关联不表示批准新工作 |
| 不计点、不进入`brief/tree/progress`字段 | 叶子按既有工作量规则计入进度 |
| 关闭不改任务 | 任务完成/取消不改台账 |

## 存储、备份与版本边界

| 情形 | 行为 |
| --- | --- |
| 旧项目无台账 | `records`返回空；`record`为`NOT_FOUND`；读取不建表 |
| 首次成功新增 | 在同一写事务创建可选台账v1扩展 |
| 完整备份 | `backup/check/restore`保留台账，恢复后可继续写 |
| 残缺、额外保留前缀对象、错误列/生成列、非法行或悬空链接 | `INVALID_STATE`；备份检查为`INVALID_BACKUP` |
| 未来台账版本 | `UNSUPPORTED_SCHEMA_VERSION` |
| 旧版本技能 | 不认识台账，也不保证维护台账规则；保存过台账的库不要与旧版本混用 |

保留前缀为`pm_project_ledger_`。核心模块只用Node.js内置能力，不依赖pi SDK。
