# 按计划任务派工

```mermaid
flowchart LR
  N[没有类型的叶子] --> S["kind-suggest：可选关键词建议"]
  S --> U{用户确认或改正}
  U -->|同意唯一建议| I[保存真实用户输入]
  I --> A["kind-apply：一次登记唯一建议"]
  U -->|多个、零个或改正| K["kind.set：逐项指定"]
  N --> SP["kind-prepare/preview/confirm：宿主智能体语义提案"]
  SP --> P
  A --> P["node-prompt：预览任务说明"]
  K --> P
  P --> R["run / jobs：派工"]
  R --> V[主智能体验收]
  V --> X[另行更新计划状态]
```

| 关键词建议与登记 | 规则 |
| --- | --- |
| `kind-suggest` | 只给确定性的关键词建议；**建议不是登记** |
| 用户查看并同意后 | 保存真实用户输入 |
| 唯一建议 | 可用`kind-apply`一次登记全部 |
| 多个、零个或需改正 | 用`kind.set`逐项指定 |
| 命令 | 不能代替用户同意 |
| 没有登记 | `node-prompt`、`run --node`和`jobs`报`NODE_KIND_MISSING` |
| 派工成功 | 只表示进程成功结束；**不等于任务完成** |

## 关键词建议（只读）

```sh
node src/project-cli.js kind-suggest --project /project [--root ROOT]
```

只列`planned`或`in_progress`、自己没有登记类型的叶子，按计划树顺序返回。`--root`不存在时报`NOT_FOUND`。命令不写计划库、不建表、不生成`kind.set`，也不调用模型。

| 类型 | 关键词（按此顺序） |
| --- | --- |
| `understand` | 调研 了解 分析 research investigate analyze |
| `design` | 设计 design |
| `plan` | 规划 拆分 plan |
| `write` | 实现 开发 编写 修复 重构 implement write fix refactor feature bug |
| `test` | 测试 test |
| `review` | 审查 复核 review |
| `conclude` | 总结 结论 summarize conclude |
| `confirm` | 验收 确认 confirm accept |

| 匹配规则 | 结果 |
| --- | --- |
| 字段 | 先看标题；标题完全没有命中时才看分类；不看说明与验收条件 |
| 中文 | 子串匹配 |
| 英文 | 不分大小写的整词；前后不能是ASCII字母、数字或下划线；不匹配词形变化 |
| 唯一类型 | `suggestion`为该类型 |
| 多个或零个类型 | `suggestion:null`；`candidates`仍按8种类型顺序列出命中类型 |
| `matches` | 按类型顺序、再按上表关键词顺序，字段为`title`或`category` |

```json
{"projectId":"…","revision":3,"rootId":null,"items":[{"nodeId":"T-1","title":"修复并测试","state":"planned","suggestion":null,"candidates":["write","test"],"matches":[{"kind":"write","keyword":"修复","field":"title"},{"kind":"test","keyword":"测试","field":"title"}]}]}
```

| 例子 | 说明 |
| --- | --- |
| 标题`实现接口`、分类`审查` | 只返回`write`；标题已命中，不再看分类 |
| 标题`修复并测试` | 命中`write`和`test`，不给唯一建议 |
| 标题`testing`或`contest` | 不命中英文整词`test` |
| 标题`不要测试` | 仍会命中`test`；这是关键词对照，不理解否定语义，须由用户判断 |

## 一次登记全部唯一建议

先运行`kind-suggest`并让用户查看；只有用户同意当前建议并把答复保存为`kind=user`输入后，才运行：

```sh
node src/project-cli.js kind-apply --project /project \
  --input U-REAL-INPUT --expected-revision 12 --actor planner [--root ROOT]
```

| 项 | 规则 |
| --- | --- |
| 范围 | 与`kind-suggest`完全相同：未登记类型的活动叶子、相同树序和相同`suggestion` |
| 登记 | 只登记唯一建议；多个或零个候选进入`skipped`，不猜测 |
| 原子性 | 全部`kind.set`在同一写事务、同一revision和一条历史中完成；并发修改返回`STALE_REVISION`，任一失败全部回滚 |
| 空结果 | `applied:[]`时不增加revision、不建类型扩展表 |
| 上限 | 最多沿用`apply`的200个操作；超过时不部分写入，用`--root`分批 |
| 输出结构 | `{projectId,revision,rootId,applied:[{nodeId,kind}],skipped:[{nodeId,candidates}]}` |
| └─&nbsp;列表顺序 | `applied`与`skipped`都按计划树顺序 |
| 边界 | 不派工、不改节点状态；`--input`必须是已有用户输入，`--actor`只是审计标签 |

关键词会误判，例如`不要测试`仍建议`test`。若用户发现已登记类型不对，用新的真实用户输入执行`kind.set`改正；不要把`kind-apply`当成语义判断或用户授权。

## 语义提案

| 语义提案 | 规则 |
| --- | --- |
| 提案者 | 宿主智能体（如Claude Code）读懂条目后提出类型 |
| 代码 | 只校验、预览和按用户确认写入 |
| 三个命令 | 都不联网、不调用模型、不派工 |
| `kind-apply` | 不采用提案 |
| 合同 | [T-085][h-085-kind-proposal] |

```mermaid
flowchart LR
  P["kind-prepare（只读）"] --> R[请求包]
  R --> H[宿主智能体判断并写提案JSON]
  H --> V["kind-preview（只读）"]
  V --> U{用户逐项确认}
  U -->|有unresolved| Q[先澄清]
  U -->|同意| I["input.add 保存原话"]
  I --> C["kind-confirm：一个事务写kind.set"]
```

```sh
node src/project-cli.js kind-prepare --project /project [--root ROOT] > request.json
# 宿主智能体读request.json，写proposal.json
node src/project-cli.js kind-preview --project /project --file proposal.json
node src/project-cli.js kind-confirm --project /project --file proposal.json \
  --input U-REAL-INPUT --expected-revision 13 --actor planner [--only A,B]
```

| 命令 | 规则 |
| --- | --- |
| `kind-prepare`：范围 | 同`kind-suggest`；至多100个叶子；超过用`--root`分批 |
| ├─&nbsp;每项 | 标题、分类、描述、验收；各截前2000码点并在`truncated`中注明 |
| ├─&nbsp;祖先 | 最近3个 |
| └─&nbsp;附加内容 | 8种类型含义、固定说明和`digest` |
| `kind-preview` | 输出`changes`（含`keyword`：同一叶子的关键词建议，供对照）、`unresolved`（`kind:null`及问题）、`notProposed`；不写、不建表 |
| `kind-confirm` | 只写`changes`（或`--only`列出的其中几项）；同一事务、同一新版本、一条历史，原因`apply confirmed kind proposal`；任一失败全部回滚；`unresolved`永不写入；写入集合为空时不写 |

| 提案`pm.kind-proposal` v1 | 规则 |
| --- | --- |
| 顶层 | `contract` `version` `projectId` `revision` `rootId` `digest` `items`，前五项与`digest`原样抄自请求 |
| `items` | 0–100项，`nodeId`不重复且在范围内；`kind`为8种之一或`null`；`reason` 1–500码点；`questions` 0–5项、每项1–300码点，`kind:null`时至少1项 |
| 文件 | UTF-8 JSON，最大1 MiB；错误消息给字段路径，不回显提案文字 |

| 是否过期 | 结果 |
| --- | --- |
| 保存用户原话或其它与范围无关的修改 | 提案仍有效；`--expected-revision`填保存后的版本 |
| 范围内叶子的标题、分类、描述、验收或状态变化，已登记类型，离开或新进入范围 | `STALE_REVISION`，重新`kind-prepare` |
| 提案`revision`大于当前版本 | `STALE_REVISION` |

提案可能出错：`keyword`与提案不同不代表哪一方对，确认前逐项看。`--input`须是用户对这些类型的真实答复；命令不能代替用户确认。

## 登记与查询

```json
{"op":"kind.set","nodeId":"T-001","kind":"write","inputId":"U-REAL-INPUT"}
{"op":"kind.clear","nodeId":"T-001","inputId":"U-REAL-INPUT"}
```

| 操作 | 规则 |
| --- | --- |
| `kind.set` | `kind`须为8种[任务类型](task-models.md)之一；再次设置会替换；相同值报`CONFLICT` |
| `kind.clear` | 未登记时报`NOT_FOUND` |
| 来源 | `inputId`必填、须存在且为用户输入；同批新建的输入和节点可被后续操作引用 |
| 原子性 | 与同批其它操作一起提交；任一失败全部回滚，含首次创建扩展表 |

```sh
node src/project-cli.js kinds --project /project [--root ROOT] [--kind write]
```

| `kinds`输出 | 规则 |
| --- | --- |
| 根结构 | `{projectId,revision,rootId,kind,items}` |
| `items`范围 | 只列已登记节点；按计划树顺序 |
| 每项字段 | `nodeId`、`title`、`state`、`kind`、`inputId` |
| 没有登记时读取 | 不建表 |
| `tree`、`brief`、`progress` | 不增加字段 |

## 预览与派工

```sh
node src/headless-cli.js node-prompt --node T-001 --project /project \
  [--prompt-file extra.txt]

node src/headless-cli.js run --node T-001 --project /project \
  --cwd /worktree --mode write --out /tmp/result.txt \
  [--prompt-file extra.txt] [--cli pi] [--sandbox bwrap|none] [--timeout 1800]
```

`jobs.json`可用`"node":"T-001","project":"/project"`代替`kind`；`promptFile`可省略。`queue`不支持`node`。

```mermaid
flowchart TD
  N[节点] --> E{存在?}
  E -->|否| X1[NOT_FOUND]
  E --> L{叶子?}
  L -->|否| X2[NODE_NOT_LEAF]
  L --> K{已登记类型?}
  K -->|否| X3[NODE_KIND_MISSING]
  K --> G{状态、验收、问题、依赖、测试依据审查均可开始?}
  G -->|否| X4[NODE_NOT_READY：列出全部原因]
  G --> C{运行配置和模式可用?}
  C -->|否| X5[沿用kind派工错误]
  C -->|是| R[启动进程]
```

`jobs`任一任务未通过，整份都不启动。计划部分在开始前生成一次，循环各轮不变；`promptFile`每轮重读。

## 任务说明

| 分段 | 内容 |
| --- | --- |
| 任务 | 编号、标题、登记类型、从根到父节点的标题 |
| 说明 | 节点原文 |
| 验收条件 | 节点原文 |
| 产品约束 | 本节点、祖先与[全局安全约束](constraints.md#常设安全约束)中的已确认项；实现、测试、审查、返工共用，不启动专项 |
| 待确认约束 | 只列提议约束的ID与标题；不得作为要求或测试依据 |
| 未决测试依据审查 | 只列本节点的未决审查、分类、决定及关联来源 |
| 固定规则 | 只做本任务，遵守[M16 项目内一致性](mandatory-rules.md#m16-项目内一致性)，不改`.pm/`、不标完成、不提交或推送。冲突时停下，最后列文件、检查结果、未完成项 |
| 补充说明 | `promptFile`原文，位于最后 |

不包含原始输入全文、其它任务、台账、负责人或历史。计划文字按原文保留并带明确分段；总UTF-8大小沿用无头任务说明的100000字节上限。

## 产品约束与测试依据

```mermaid
flowchart LR
  C["本节点、祖先及全局安全约束"] --> P["任务说明"]
  R["本节点的open审查"] --> P
  R --> G{"派工门禁"}
  G -->|允许| D["按登记类型派工"]
  G -->|阻断| S["只暂停本节点"]
```

| 未决审查决定 | 派工门禁 |
| --- | --- |
| `ask-user` | 所有类型阻断；`NODE_NOT_READY`列出审查ID |
| `fix-test` | 只放行`test`、`review`；其它类型阻断并列出审查ID |
| `fix-implementation` | 不阻断 |
| `fix-environment` | 不阻断 |

门禁只读取本节点的`open`审查，不影响其它节点。约束扩展不存在时，产品约束段显示“（无已确认约束）”。

## 结果、验收与边界

| 项 | 规则 |
| --- | --- |
| `run` / `jobs`结果 | 与按`kind`派工相同，另含`node` |
| 计划库 | `run`、`jobs`、`node-prompt`均只读 |
| 验收 | 主智能体检查输出、diff和测试后，另行决定是否更新状态 |
| 备份/追踪 | 类型扩展随数据库备份恢复；`input`/`unused`把登记来源算作已使用，但输出形状不变 |

| 错误 | 含义 |
| --- | --- |
| `NOT_FOUND` | 节点不存在 |
| `NODE_NOT_LEAF` | 节点有子节点 |
| `NODE_KIND_MISSING` | 未先`kind.set` |
| `NODE_NOT_READY` | 状态、验收、问题、前置任务或未决审查不允许派工；消息列出全部原因及相关审查ID |
| `RUNTIME_NOT_READY` / `TASK_MODELS_NOT_CONFIGURED` | 运行配置未确认或旧配置没有任务类型 |
| `KIND_NOT_HEADLESS` | 类型配置为`host`/`advisor`，或与显式CLI冲突 |
| `AGENT_MODE_UNSUPPORTED` | 登记命令没有所选模式 |
| `SANDBOX_UNSUPPORTED` | 登记命令被要求使用`bwrap` |

[h-085-kind-proposal]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/085-kind-proposal.md
