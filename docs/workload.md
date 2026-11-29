# 工作量确认与加权进度

已实现的确定性口径：**仅叶子计权，父级汇总；只有验收通过且标记 done 的叶子计入完成量。** 点数为数字1/2/3/5/8，不是工时。8点建议拆分，但不会被代码自动禁止或拆分。

具体任务的点数必须由智能体提出、用户明确确认后采用。其他项目须先确认适用的统计口径；不能把本开发项目的批准、任务估计或问题ID当成它们的决定。当前只实现本文口径，不假称其他算法已可配置。

## 提案 → 人类确认 → 查询

所有写入仍通过 `apply` 原子批次，带刚读取的项目 `expectedRevision`、actor、reason；不要手写SQL绕过保护。批次格式见[项目数据协议](project-database.md)，完整字段见[T-003契约](tasks/003-weighted-progress.md)。

支持三种操作，以下仅为需替换ID/内容的形状示意，不是真实用户批准：

```json
{"op":"workload.propose","id":"W-EXAMPLE","nodeId":"TASK-EXAMPLE","points":3,"rationale":"相对工作量建议，说明实现、测试及联调范围"}
```

1. 先核对叶子范围、标题、描述及验收条件；给出点数和简要依据。`propose` 只保存候选，不产生正式权重。
2. 向用户展示指定候选；将其真实答复原样保存为 `input.add(kind=user)`。不能把模型自述或工具观察改标为人类批准。
3. 只有原话确实同意该候选时，应用 `{"op":"workload.confirm","id":"W-EXAMPLE","inputId":"U-REAL-ANSWER"}`。来源输入和确认可在同批依次写入。
4. 用户撤回时，应用 `{"op":"workload.revoke","id":"W-EXAMPLE","inputId":"U-REAL-REVOCATION","reason":"实际撤销原因"}`。这撤销估计，不取消任务。

代码校验候选ID、当前生命周期、user来源和范围一致性，不能认证操作者身份或理解“可以”到底同意了什么；执行者必须核对上下文。旧候选、重复确认、非人类来源和过期项目版本不能当作成功。

```sh
node src/project-cli.js workload --project /path/to/project --id TASK-EXAMPLE
node src/project-cli.js progress --project /path/to/project
node src/project-cli.js progress --project /path/to/project --root GROUP-EXAMPLE
```

路径相对技能安装目录；在别处运行须用脚本绝对路径。始终显式选择项目，含空格的路径加引号。

`workload` 返回 `{nodeId,proposal,confirmed,effectivePoints}`：proposal是最新登记候选（可能已经关闭），confirmed是当前仍适用的正式估计。新候选不会顶掉旧有效正式值；撤销新候选也不影响旧值。撤销正式值不会自动恢复更旧估计。历史记录保留，操作和来源可由 `history` 分页追溯；本版不提供完整历史快照重建。

## 进度结果如何读

`progress` 返回项目ID/revision、rootId、状态、点数、百分比和诊断ID数组；全部SELECT使用同一读取快照。

| status | 含义 | totalPoints / completedPoints / percentage |
| --- | --- | --- |
| ready | 所有纳入叶子都有有效确认权重 | 总点数 / done点数 / 精确四舍五入到2位的数字百分比 |
| missing_weights | 有叶子缺少有效确认 | 三者均null，不能把缺项按0或默认1点补齐 |
| empty | 空项目或选中叶子全已取消 | 0 / 0 / null，不伪造0%或100% |
| scope_conflict | 非取消叶子有已取消祖先 | 三者均null，必须先明确处理范围 |

- `includedLeafIds`、`cancelledLeafIds`、`scopeConflictIds` 划分选中叶子；`missingWeightIds` 是纳入项中的缺权重项。数组稳定按ID排序。
- `knownTotalPoints` / `knownCompletedPoints` 只描述明确范围内已有确认的部分，不冒充完整总量。**不要用这两个部分值自行除出“项目进度”。**
- 自身 cancelled 的叶子不计总量、不算完成；取消原因写入变更reason/节点说明，历史保留。范围缩小不是新完成成果，不能为提高百分比擅自取消任务。
- 取消父级不代表自动取消后代；子树查询也检查根之外的取消祖先。遇到冲突只返回诊断，不修改节点或控制外部进程。
- 父级不另赋权；分类不会隐式排除某些叶子。务必把实际工作完整拆入叶子，避免父节点只有缺陷子项却遗漏核心工作，或重叠拆分重复估计。
- 100%只表示**已登记范围内**的有效叶子权重全部完成，不是全部产品目标已经交付的证明。依赖、未登记需求、最终整体验收仍需管理。
- `brief` 保持旧结构，只有状态数量，不偷偷增加百分比。需要指标时显式调用progress，不能靠模型推算。

## 范围变化的保守策略

以下是本版本的工程失效策略，不是用户对新点数的自动确认：

- title、description、acceptance变化，变成父节点，或被取消，会使旧active估计 invalidated；不将父权重分配给孩子。
- 仅移动、改变分类/普通状态、证据、来源或关联问题，不单独使估计失效。done仍须满足原有验收/证据/澄清门禁。
- 旧记录按批次最终状态判断；同批暂改又恢复不失效。跨批恢复内容、取消后重开、重新变叶子，不自动复活已失效批准。
- 本批新提案或新确认若到最终状态不再适用，整个批次拒绝、回滚，不能报成功再丢掉刚确认的权重。
- 历史提案不删除，关闭原因/版本保留。查询会再次核对当前范围，但不会写入修补被旧客户端改坏的状态。

## 可重建合成演示

在技能仓库目录执行，**只使用新临时项目；不要指向真实开发库**：

```sh
PROJECT="$(mktemp -d /tmp/pm-workload-demo.XXXXXX)"
node src/project-cli.js init --project "$PROJECT" --name '合成演示' --objective '非真实用户批准'
node src/project-cli.js apply --project "$PROJECT" --file examples/workload-demo.json
node src/project-cli.js progress --project "$PROJECT" --root DEMO-ROOT
```

[示例](../examples/workload-demo.json)明确标记为合成user输入：2点done、3点planned、另一个已取消叶子。已实测输出总5点、完成2点、40%；**不是本项目的实际完成比例**。演示结束后自行删除上述临时项目。

## 存储与限制

- 仍用每项目唯一主库和项目revision/审计。基础project schema保持v1；可选 `pm_project_workload_schema` 为v1。
- 首次成功propose才在同一事务创建扩展；初始化、构造器和查询不创建它。DDL、状态、revision、审计一起提交或回滚；future/残缺扩展拒绝，不覆盖。
- 与runtime和无关表共存；本地审计不是安全沙箱。旧程序不理解新扩展，不保证它写入时也维护新约束，升级后应使用新API。
- 不提供新增调度/暂停能力、依赖图、负责人/工期、专门风险流程或HTML。Node22.13和其他宿主仍未完成端到端验证。
- 当前读实现会扫描节点/估计，尚无大规模性能承诺。累计安全整数溢出有代码保护；未用不可行数量的合法叶子做动态溢出测试。

验收与修复证据见[T-003报告](reports/003-weighted-progress.md)。
