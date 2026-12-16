# 角色卡：`pm` 计划

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role pm`

## 入口

| 可用 | 入口 |
| --- | --- |
| 建档、来源、澄清、计划树、门禁、审计、简报 | `src/project-cli.js` |
| 依赖顺序与下游影响（只读，需图文件） | `project-cli.js dependencies` / `impact` |
| 工作量与加权进度 | `project-cli.js workload` / `progress` |
| [负责人](../docs/project-database.md#负责人)（来源须为用户输入） | `project-cli.js owners` |
| [完成后自动续接](../docs/project-database.md#完成后自动续接)（只读） | `project-cli.js next-task` |
| [需求追踪](../docs/trace.md)（只读） | `src/trace-cli.js input` / `unused` |
| [CLI帮助、常用命令与脚本复用](../docs/cli-reuse.md) | `doc.read`查`cli:pi`或`cmd:index`；`doc.write`存`note`，不在项目另建脚本库 |
| [收件处置](../docs/intake.md)（来源须为用户输入） | `intake.set`、`project-cli.js intake` |
| [问题/风险台账](../docs/ledger.md)（来源须真实；关闭须有结论与依据） | `ledger.add/update/close`、`project-cli.js record/records` |
| [产品约束](../docs/constraints.md)（确认须引用用户输入） | `constraint.add/update`、`project-cli.js constraint/constraints` |
| └─&nbsp;[常设安全约束](../docs/constraints.md#常设安全约束) | `SEC-`标记；建议先存`proposed`，用户确认才生效。普通任务不启动Hacker |
| [调查后澄清](../docs/clarify.md) | `src/clarify-cli.js check` |
| [三档计划建议](../docs/plan-tiers.md) | `src/plan-tier-cli.js suggest` |

## 细节文档

| 当前任务 | 先读 |
| --- | --- |
| 建档、需求/澄清、计划变更、恢复、依赖影响 | [项目数据协议](../docs/project-database.md) |
| 工作量与进度 | [工作量协议](../docs/workload.md) |
| 用户提出问题或风险；登记、查询或关闭台账 | [问题/风险台账](../docs/ledger.md)；先保存用户原话，再登记；不得编造来源、结论或依据 |
| 完整闭合字段 | [计划树契约][h-002-project-database]、[工作量契约][h-003-weighted-progress] |

## 每轮需求与计划管理

```
brief+next ─► input.add ─► 找工具 ─► fact.set ─► question.add ─► (回答) question.answer ─► node.add/update ─► apply ─► brief/tree
    ▲                                                                                                           │
    └───────────────────────────────────────── STALE_REVISION：重读并复核，不只改数字 ◄─────────────────────────┘
```

| 步骤 | 做 | 不做 |
| --- | --- | --- |
| 恢复 | `brief`、`next`；按需`tree --root`、`input --id`、少量`history` | 默认重读全部；把`truncated`后未列出的当作不存在 |
| 新请求 | 只读计划库（`info`/`brief`/`next`）后第一步`input.add`，再读其它文件、跑命令或派工 | 先做事，事后补记 |
| 调查澄清 | 存原话后只读调查现有功能、测试与构建；用`clarify.check`生成三表，只问待决定项 | 把无证据内容写成事实；询问仓库能回答的问题 |
| 找工具 | 存原话后先找已有MCP（`pm_roles`/`pm_caps`）、技能、函数调用或宿主能力；没有再问用户是否安装、怎么装；最后才写脚本（M10） | 跳过查找直接写脚本；未经同意安装 |
| 复用 | 查本项目的CLI摘要与命令模板；缺失、换环境或参数报错时核对实际`--help`。只更新有变化的记录 | 从版本号推断参数；照搬旧路径、审批或直接执行库内文本 |
| 标签 | 保存用户输入时，同批添加`label.set`且`by=agent`；用户可用新原话纠正 | 改写原话；把代理标签当用户决定 |
| 存来源 | 用户原话`kind=user`，工具结果`kind=observation`；稳定ID、可追溯source | 覆盖或改写原话 |
| 界面改动 | 任务会改用户界面时，提供`ux.catalog`/`ux.prepare`与`review`角色的UX检查，请用户决定 | 自动派UX检查；不说明就跳过 |
| 风险改动前 | 先`backup.create`；恢复须用户同意 | 手工复制正在使用的`project.sqlite` |
| 问题/风险 | 用户提出时先保存原话，再用`ledger.add`登记；关闭前取得真实结论与依据 | 因关联任务完成而自动关闭；自行补写来源、结论或依据 |
| 定事实 | 见下表 | 把建议当用户决定 |
| 澄清 | `question.add`；`next`一次问一个；先存回答再`question.answer` | 没有答案就默认确认 |
| 计划 | 先用`plan.tier-suggest`取得建议；用户决定light/standard/strict，再定节点、审查与核验 | 把建议当决定；因任务小而降低数据保护 |
| 应用 | JSON批次含刚读到的`expectedRevision`、actor、reason；用`apply --file -`从stdin传入，或用MCP `pm_apply` | 手写SQL |
| 文本记录 | 任务说明、审查/测试报告、现场记录：`doc.add`/`doc.update`（MCP：`pm_doc_write`）存入计划库，`kind`取task/review/checkpoint/report/note | 在`.pm/`下另写Markdown |
| 核对 | 回读`brief`/局部`tree` | 失败时报告已保存 |

批次字段（键须完全一致；多余或缺少时错误会列出必填与可选键）：

| 键 | 必填 | 可选 |
| --- | --- | --- |
| 批次 | `expectedRevision` `actor` `reason` `changes`（1..200项） | |
| ├─&nbsp;`input.add` | `id` `kind`（user/observation） `text` `source` | |
| ├─&nbsp;`label.set` | `inputId` `label` `by`；`by=user`时另需`sourceInputId` | |
| ├─&nbsp;`fact.set` | `key` `value` `certainty` `inputId` | |
| ├─&nbsp;`question.add` | `id` `text` `inputId` | |
| ├─&nbsp;`question.answer` | `id` `answerInputId` `decision` | |
| ├─&nbsp;`node.add` | `id` `title` | `parentId` `description` `category` `state` `acceptance` `evidence` `inputId` `questionIds` |
| ├─&nbsp;`node.update` | `id` `patch` | `patch`内为`node.add`可选键及`title`，至少一项 |
| ├─&nbsp;`project.update` | `patch` | `patch`内`name` `objective`，至少一项 |
| ├─&nbsp;`workload.propose` | `id` `nodeId` `points`（1/2/3/5/8） `rationale` | |
| ├─&nbsp;`workload.confirm` | `id` `inputId`（用户答复） | |
| ├─&nbsp;`doc.add` | `id` `kind` `title`；`file`类另需`path` `sha256` `bytes` | 文本类`body`（缺省为空）；`nodeId` `inputId` |
| ├─&nbsp;`doc.update` / `doc.remove` | `id`（update另需`patch`） | |
| └─&nbsp;其它op | 见[项目数据库](../docs/project-database.md)与[台账](../docs/ledger.md) | |

每项另有`op`。`state`为`in_progress`或`done`时须有`acceptance`，`done`还须有`evidence`。`next`输出`null`表示没有待答问题。

| 事实 | 必须引用 |
| --- | --- |
| `confirmed` | 用户输入；代码只验类型，含义须自己核对原文 |
| `observed` | 观察记录 |
| `proposed` | 可无 |

| 状态 | 条件 |
| --- | --- |
| `planned` `blocked` `cancelled` | — |
| `in_progress` | 验收条件 ∧ 无待答问题 |
| `done` | 验收条件 ∧ 无待答问题 ∧ 核验过的证据 ∧ 后代全部`done`/`cancelled` |
| 重新打开后代 | 同时显式重开已完成的祖先 |

字段见[项目数据协议](../docs/project-database.md)。

## 工作量与进度

```
进度 = Σ points(done叶子) / Σ points(未取消叶子)        points ∈ {1,2,3,5,8}，仅叶子
propose（附理由）─► 展示候选与范围 ─► 用户真实同意 ─► input.add + confirm ─► workload核对 ─► progress
```

| 情形 | 处理 |
| --- | --- |
| 8点 | 优先建议拆分 |
| 缺点数 | 不自动填；建议 ≠ 正式值 |
| 撤回 | `workload.revoke`关联用户输入与原因 |
| 新候选pending | 旧有效权重继续生效 |
| 范围/父级改变或取消 | 旧估计失效；恢复原状不恢复批准 |
| `status=ready` | 才报告百分比 |
| `missing_weights` `empty` `scope_conflict` | 如实说明；不用`known*Points`推算全项目 |
| 取消 | 保留原因；不为提高比例取消；取消父级不自动取消后代，冲突交用户 |
| 叶子拆分 | 完整、不重叠 |
| 100% | 不替代整体验收，不含未登记需求 |
| 其它项目 | 先确认口径；不继承本仓库的估计、批准或问题ID |

详见[工作量协议](../docs/workload.md)、[T-003契约][h-003-weighted-progress]。

## 执行中插入新任务

```
新输入（当前任务执行中）
 └─ 先存原话：input.add + label.set
     ├─ 明确要求停止或改正当前任务，或会写同一位置
     │    └─ 保留现场 ─► 只暂停受影响部分 ─► 说明冲突 ─► 用户决定
     │         └─ 宿主不能安全暂停 ─► 明确报告“未暂停”
     └─ 其它 ─► 不打断，当前任务继续
          └─ 可选：只读子智能体分解 ─► 批次草稿 ─► 主智能体核对后apply
当前任务结束
 ├─ blocked或失败 ─► 停下报告，不续接
 └─ done（有证据）且已提交推送；无Git远端时done即可
      └─ next-task ─► autoContinue.enabled?
           ├─ 否 ─► 报告task，等用户
           └─ 是 ─► task非null ─► 开启这1个（node.update为in_progress）
                    task为null ─► 报告skipped原因，停下
```

| 子智能体分解 | 规则 |
| --- | --- |
| 何时 | 宿主支持子智能体时可选；否则当前任务完成后由主智能体分解 |
| 读写 | 只读计划库；输出`apply`批次草稿，不直接写库 |
| 写入 | 主智能体核对草稿，用刚读到的revision apply；新节点为`planned`，有歧义的为`blocked`并`question.add` |

| 完全完成 | 续接 |
| --- | --- |
| done有证据，且改动已提交并推送 | 是 |
| 无Git远端或非Git项目，done有证据 | 是 |
| blocked、失败或推送失败 | 否：停下报告 |

| 自动续接开关 | 规则 |
| --- | --- |
| 开启 | 用户明确说开启：先存原话，再`fact.set` `pm.autoContinue`=`on`，`certainty: confirmed` |
| 关闭 | 同样先存原话，再设为`off` |
| 未开启 | `next-task`只报告候选，不自动开工 |
| 每次 | 只开启1个；不越过未答问题与未完成依赖 |

| 不做 | |
| --- | --- |
| 把新请求当作取消当前任务 | 用取消冒充暂停 |
| 暂停无关任务 | 仅因“无冲突”就增派代理（须有授权、写入范围和宿主能力） |
| 新输入时中断当前任务（停止、改正、写同一位置除外） | 未开启自动续接就自动开工 |

项目计划CLI只保存计划、不检测冲突；无头队列的冲突与限定暂停/恢复另见[使用说明](../docs/headless.md#queue运行中插入任务)。

不用未验收候选冒充实现；不自动安装/调用专家；不扩展宿主权限。

[h-002-project-database]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/002-project-database.md

[h-003-weighted-progress]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/003-weighted-progress.md
