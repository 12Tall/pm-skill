# T-068：按计划任务派工

来源：`U-NODE-DISPATCH-OK`；计划项`H-NODE-DISPATCH`。

```mermaid
flowchart LR
  K["kind.set 登记类型"] --> D[("计划库")]
  D -->|"run --node T-001"| G{"叶子、已登记、可开始?"}
  G -->|否| X["报错，不启动进程"]
  G -->|是| P["标题+说明+验收 → 任务说明"] --> M["按类型解析模型或命令"] --> R["派工，保存结果"]
  R --> V["主智能体验收后才改状态"]
```

## 1. 登记类型

类型取值为`src/task-models.js`的`TASK_KINDS`。代码不猜类型。存储仿照负责人扩展（`src/owner-store.js`）：独立的扩展表，首次`kind.set`才创建，读取不建表。

| 批次操作 | 字段 | 规则 |
| --- | --- | --- |
| `kind.set` | `nodeId` `kind` `inputId` | 来源必填且存在；可登记给任意节点，含同批新建的；再次设置即替换 |
| `kind.clear` | `nodeId` `inputId` | 没有登记时报错，错误码同`owner.clear`的对应情形 |

与其它操作同批时任一失败全部回滚，含首次建表。`history`照常记录。错误码、来源规则、重复操作规则都与`owner.*`一致。

| 查询 | 输出 |
| --- | --- |
| `project-cli.js kinds --project ROOT [--root ID] [--kind KIND]` | `{"projectId","revision","rootId","kind","items":[{"nodeId","title","state","kind","inputId"}]}`，只列已登记的节点，按计划树顺序；API为`store.kinds({rootId, kind})` |

| 接入 | 规则 |
| --- | --- |
| 备份、检查、恢复 | 认识此扩展；损坏→`INVALID_BACKUP`，未来版本→`UNSUPPORTED_SCHEMA_VERSION`，与负责人扩展同样处理 |
| 追踪 | `trace-cli.js input`与`unused`把它对来源的使用算作使用；输出形状不变 |
| 没有登记类型的项目 | 现有API、CLI输出与数据库内容不变；`tree` `brief` `progress`不增加字段 |

## 2. 派工

```sh
node src/headless-cli.js run --node T-001 --project ROOT --cwd DIR --mode read-only|write --out FILE \
  [--prompt-file EXTRA] [--cli pi] [--sandbox bwrap|none] [--timeout SECONDS]
node src/headless-cli.js node-prompt --node T-001 --project ROOT [--prompt-file EXTRA]
```

`jobs`的任务也可写`"node":"T-001","project":"ROOT"`代替`kind`，`promptFile`可省略。`queue`不支持`node`→`INVALID_ARGUMENT`。`node`与`kind` `model` `effort` `command`互斥；须与`project`同用。

| 检查（在同一个读事务里，先于启动任何进程，按此顺序） | 错误码 |
| --- | --- |
| 节点不存在 | `NOT_FOUND` |
| 有子节点 | `NODE_NOT_LEAF` |
| 没有登记类型 | `NODE_KIND_MISSING`，消息写明用`kind.set` |
| 状态不是`planned`或`in_progress`；验收条件为空白；关联问题仍未回答；库中存有依赖且前置任务未`done` | `NODE_NOT_READY`，消息列出全部原因 |
| 运行配置未确认、`KIND_NOT_HEADLESS`、`AGENT_MODE_UNSUPPORTED`、`SANDBOX_UNSUPPORTED` | 与`--kind`相同 |

`jobs`里任一任务不通过，整份都不启动。`jobs`的任务说明中来自计划的部分在开始前生成一次，以后各轮不变；`promptFile`仍每轮重读。

| 任务说明（确定性生成，`node-prompt`原样打印，`run`发出同样的文字） | 内容 |
| --- | --- |
| 任务 | 编号、标题、类型、从根到父节点的标题 |
| 说明与验收条件 | 节点原文 |
| 固定规则 | 只做这个任务；不修改计划库`.pm/`；不把任务标为完成；不提交、不推送；做不到或有歧义就停下说明；最后列出改动的文件、运行过的检查与结果、未完成项 |
| 补充说明 | `--prompt-file`原文，在最后 |

不含：原始输入全文、其它任务、台账、负责人、历史。计划文字可能含任何字符，须原样保留并明确分段。总大小沿用现有任务说明的上限与错误。

| 结果 | 规则 |
| --- | --- |
| JSON | 与`--kind`相同，另加`node`；`jobs`的每行结果同样加`node` |
| 计划库 | `run` `jobs` `node-prompt`都不写计划库 |

## 3. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/node-dispatch.md` | 新建，以图表为主：登记、预览、派工、验收、错误、边界。写明：任务说明会发给所选模型；派工成功不等于任务完成 |
| `docs/headless.md` `docs/task-models.md` `docs/project-database.md` `docs/backup.md` `docs/trace.md` `docs/testing.md` | 只改有关之处；没有则不改 |
| `SKILL.md` `README.md` | 加入口与按需读取行；“按计划自动判断任务类型并派工”改为：类型仍须登记，不自动判断 |
| 帮助 | 两个CLI的`--help` |

有上下级的数据用树形表格，其余用普通表格；表格单元里的竖线要转义。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/kind-store.js` `src/node-dispatch.js` `src/project-store.js` `src/project-validation.js` `src/project-cli.js` `src/project-backup.js` `src/trace.js` `src/headless-cli.js` `src/headless-jobs.js` `src/headless-queue.js` `test/node-dispatch.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/node-dispatch-acceptance.test.js`：各表各行，只用公开API与CLI，用模拟智能体命令 |

不改`src/headless.js`、`hosts/`、`docs/compaction-limit.md`（另一任务在改）。不调用任何模型，只用合成临时项目。
