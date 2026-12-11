# 输入影响追踪

只读查看一条输入被哪些当前记录引用，以及哪些历史批次提到它；不按文字猜测，不判断需求是否完成。

```mermaid
flowchart LR
  I["输入 ID"] --> F[事实]
  I --> Q[问题：来源 / 回答]
  I --> N[任务：来源 / 证据]
  I --> W[工作量：确认 / 撤销]
  I --> D[当前依赖边]
  I --> K[节点任务类型登记]
  I --> H[相关历史批次]
  I -.->|台账来源由历史中的ledger操作计入使用| H
```

## 用法

```sh
node src/trace-cli.js input  --project /绝对路径/项目 --id U-001
node src/trace-cli.js unused --project /绝对路径/项目
node src/trace-cli.js unused --project /绝对路径/项目 --kind user
```

JavaScript API：

```js
import { traceInput, unusedInputs } from "./src/trace.js";

const trace = traceInput(projectDir, "U-001");
const unused = unusedInputs(projectDir, { kind: "observation" });
```

| 命令 | 输出 |
| --- | --- |
| `input` | `projectId`、`revision`、`input`、`facts`、`questions`、`nodes`、`workload`、`dependencies`、`history` |
| `unused` | `{projectId,revision,kind,inputs}`；未给`--kind`时`kind:null` |

成功为stdout单行JSON；失败为stderr单行`{"error":{"code","message"}}`，退出码非0。

## 字段

| 字段 | 内容 / 顺序 |
| --- | --- |
| `input` | `{id,kind,source,addedRevision}`；不含输入原文 |
| `facts` | `{key,certainty}`，按`key` |
| `questions` | `{id,state,roles}`；角色固定为`source`、`answer` |
| `nodes` | `{id,title,state,roles}`；角色固定为`source`、`evidence` |
| `workload` | `{id,nodeId,roles}`；角色固定为`confirm`、`revoke` |
| `dependencies` | `{prerequisiteId,dependentId}`，按两个ID |
| `history` | `{revision,createdAt,ops}`，按revision；`ops`保持批内原顺序 |
| `unused.inputs` | `{id,kind,addedRevision}`，按ID |

`addedRevision`来自包含该`input.add`的历史批次；找不到时为`null`。

## 判定边界

| 会做 | 不会做 |
| --- | --- |
| 只认数据库中的明确ID引用 | 不搜索标题、描述、事实值或输入原文中的相似文字 |
| 任务证据整段去首尾空白后须恰好等于输入ID | 不把“日志见 U-001”算作证据引用 |
| 历史只按契约记录`input.add.id`与字面字段`inputId` | 不返回actor、reason、输入正文或其它变更内容 |
| `unused`还排除历史中被非`input.add`变更引用过的输入；`ledger.*`和`kind.*`的`inputId`因此算作使用 | 不增加台账或任务类型输出字段，不把“当前没有引用”自动解释成可删除 |
| 同一只读事务读取一个revision | 不改库字节、表、revision或历史；没有可选扩展时不建表 |

同一条变更多次引用同一输入，只说明该变更有引用记录；不说明需求已满足、任务已完成或证据已验真。未知的其它扩展不参与追踪。

## 错误

| 代码 | 情况 |
| --- | --- |
| `INVALID_ARGUMENT` | 命令、选项、ID或`kind`非法 |
| `NOT_FOUND` | `input`指定的输入不存在 |
| `NOT_INITIALIZED` | 项目未建档 |
| `UNSUPPORTED_SCHEMA_VERSION` | 计划库或已存在的可选扩展版本不支持 |
| 其它计划库错误码 | 路径、状态或数据库结构不合法 |

契约：[T-046][h-046-trace]。测试：

```sh
node --test test/trace.test.js test/trace-acceptance.test.js
npm test
```

[h-046-trace]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/046-trace.md
