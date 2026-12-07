# T-046：从一条输入追踪它的影响（E3切片5）

来源：`IMPR-E3`，`U-ADD-MORE-TASKS-4`。只读；只用库里明确记录的引用，不按文字猜测；不判断需求是否已满足。

```mermaid
flowchart LR
  I["输入 U-…"] --> F[事实] & Q[问题] & N[任务] & W[工作量确认] & D[依赖]
  N --> S["状态 · 下级数量"]
  I --> H["提到它的变更批次"]
```

## 命令与API

`node src/trace-cli.js input --project ROOT --id ID` 与 `node src/trace-cli.js unused --project ROOT [--kind user|observation]`，标准输出一行JSON；错误格式、退出码、`--help`同`backup-cli.js`。

`src/trace.js`：`traceInput(projectDir, id)`、`unusedInputs(projectDir, {kind})`。

| `input`的字段 | 内容 |
| --- | --- |
| `projectId` `revision` | — |
| `input` | `{id,kind,source,addedRevision}`；**不含原文** |
| `facts` | 当前引用它的事实：`[{key,certainty}]` |
| `questions` | 当前以它为来源或回答的问题：`[{id,state,roles}]`；`roles`取`source` `answer`，按此顺序；库中不存在的角色不出现 |
| `nodes` | 当前以它为来源，或以它的ID作为证据的任务：`[{id,title,state,roles}]`；`roles`取`source` `evidence`；证据只在整段去首尾空白后恰好等于该ID时算 |
| `workload` | 以它确认或撤销的工作量候选：`[{id,nodeId,roles}]`；`roles`取`confirm` `revoke` |
| `dependencies` | 当前引用它的依赖边：`[{prerequisiteId,dependentId}]` |
| `history` | 变更中任一`inputId`或`input.add`的`id`等于它的批次：`[{revision,createdAt,ops}]`；`ops`为该批中相关变更的`op`，按原顺序；不含actor、reason、正文 |

`unused` → `{projectId, revision, kind, inputs:[{id,kind,addedRevision}]}`：上表`facts`到`dependencies`全为空，且历史中除`input.add`外没有变更引用它的输入。未给`kind`为`null`。

| 规则 | |
| --- | --- |
| 排序 | 各列表按ID（事实按`key`，边按两个ID）码点排序；历史按revision |
| `addedRevision` | 含该`input.add`的批次；历史里没有则`null` |
| 扩展 | 没有工作量或依赖扩展时对应列表为空，不建表；未知的其它扩展忽略 |
| 读取 | 全部来自同一revision的一致快照；库字节与表不变 |
| 错误 | 输入不存在→`NOT_FOUND`；非法参数→`INVALID_ARGUMENT`；其它沿用计划库错误码，先用`ProjectStore`打开校验 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/trace.js` `src/trace-cli.js` `test/trace.test.js` `docs/trace.md` |
| 独立测试 | `test/trace-acceptance.test.js` |

不改现有文件；`ProjectStore`不够用时，可另开只读连接在一个读事务中查询。`docs/trace.md`：中文，少文字，用图和表格，写明用法、字段、限制（同一条变更多次引用只说明有记录，不说明需求已完成）、测试命令。
