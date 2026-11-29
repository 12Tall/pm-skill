# T-003：工作量提案、确认与加权进度（实施/验收契约）

状态：实现、两轮修复及主智能体验收已完成，完整回归97/97，见[验收报告](../reports/003-weighted-progress.md)。原接口契约保持不变；业务原则来自用户确认，下列API、保守失效策略和错误表达是工程设计，不冒称用户逐项指定。

## 目标、范围与来源

- R-016：按预计工作量加权；R-017：智能体提案、用户确认后采用。
- R-018：只接受数字 1/2/3/5/8 点，不是工时；8 点建议拆分但允许保存。
- R-019：仅完成且验收通过、标记 done 的任务贡献已完成工作量。
- R-021：已明确取消的任务排除出总量，不算完成，保留原因与历史；不授权自动取消。
- R-023 / U-011：只给叶子任务赋权，父级只汇总，不重复计权。U-012“继续”不是具体估计授权。
- R-020/R-022：新增任务不默认终止当前工作，冲突保留现场、仅暂停受影响部分并交用户决定；宿主无安全暂停能力时如实报告。

JavaScript ESM / Node 原生能力，无新依赖、无 pi SDK。保留 T-001/T-002 的公共方法、返回结构和行为，尤其 **brief 不新增进度字段**。不实现调度、HTML、依赖图、负责人/工期或跨宿主压缩。不得给本项目真实任务擅自赋权或替用户确认 runtime。

## 存储、兼容和事务

- 唯一业务库仍为 `<显式项目目录>/.pm/project.sqlite`。保留 `pm_project_schema` version=1、所有旧列/表和独立 runtime 状态。
- 使用可选扩展：`pm_project_workload_schema(id,version)`，单行 id=1/version=1；数据表使用保留前缀 `pm_project_workload_`。具体数据表列由实现者决定。
- **只有首次成功 workload.propose 所在的写事务创建扩展表。** initialize、构造器和任何查询均不创建扩展；无扩展时视为没有工作量记录。失效提案或后续失败必须回滚首次 DDL、数据、revision 和审计。
- 扩展版本不为1时拒绝 `UNSUPPORTED_SCHEMA_VERSION`。扩展表残缺、存在数据表却没有合法版本记录等拒绝 `INVALID_STATE`，不修复/覆盖。构造、initialize、apply 及新增读取方法检查扩展；apply/读取在各自事务内重检，避免旧连接绕过后来出现的未来版本。
- 所有新增操作使用既有 `ProjectStore.apply`、全局项目 expectedRevision、BEGIN IMMEDIATE 和 `pm_project_history`，不另设业务 revision。变更和隐式失效与审计原子提交。
- 工作量/进度的多次 SELECT 放在同一 readTransaction 内，版本、树和估计必须是同一快照；查询不写入。
- 历史提案数据不得删除，操作及用户来源保留在审计。旧客户端可以不理解扩展；不宣称旧程序写入也会维护新约束。新读取仍核对当前任务范围，不能盲信历史 confirmed 标志。

## 新增批次操作

继承 T-002 的 ID、稠密数组、普通数据对象、未知字段、原文来源及批次1..200项验证。所有字段必填，无可选字段；文字 trim 后非空，错误不回显输入。

1. `workload.propose`: `{op,id,nodeId,points,rationale}`。
   - id 是全局唯一提案 ID；nodeId 引用现有、非 cancelled 的叶子节点；points 必须是数字 1/2/3/5/8；rationale 长度1..4000。
   - 记录不可改写的点数、理由和节点范围快照 `scope={title,description,acceptance}`，以及 proposedRevision。提案初态 proposed。
   - 同节点新提案使原 proposed 提案 superseded，但**不替换仍有效的 confirmed 权重**。实际登记顺序决定最新提案，不能按 ID 字典序猜测，同批多提案也要明确。
2. `workload.confirm`: `{op,id,inputId}`。
   - id 必须是该节点当前仍 proposed 的候选；inputId 必须引用 user 输入，可由本批前面 input.add 建立。
   - 核对仍为非取消叶子、范围快照相等；通过后 confirmed，记录 answerInputId 和 confirmedRevision；原 confirmed 提案变 superseded。重复/旧候选/失效确认拒绝。
3. `workload.revoke`: `{op,id,inputId,reason}`。
   - 撤销仍 proposed 或 confirmed 的指定提案，inputId 必须为 user，reason 长度1..4000；状态 revoked。
   - 撤销 pending 候选不影响旧正式权重；撤销正式权重后不自动恢复更旧估计。节点状态不变。其余历史状态不能再次撤销。

来源检查不能判断人类答复的真实语义，智能体仍须展示指定候选并核对原话；审计不是身份认证。引用缺失 NOT_FOUND，提案 ID 重复 CONFLICT，非法生命周期/来源/范围 INVALID_STATE，形状/点数非法 INVALID_ARGUMENT，过期全局版本 STALE_REVISION。

## 范围变化及失效：保守工程策略

- title、description、acceptance 中任一值变化，或节点变为非叶子/cancelled，会让其原 active（proposed/confirmed）估计 invalidated；原因分别为 `scope_changed`、`not_leaf`、`cancelled`，优先顺序 not_leaf → cancelled → scope_changed。
- parentId、category、state 的正常 planned/in_progress/blocked/done 变换、evidence、inputId、questionIds 变更本身不使估计失效；done 的验收/证据门禁仍由 T-002 执行。
- 按批次**最终状态**处理旧记录的失效，不因暂时修改又改回的同批中间状态失效。重新改回原内容、取消后重开或非叶子重新变叶子，不自动恢复已 invalidated 权重；必须新提案和确认。
- 提案/确认操作当时须符合范围；若本批新提案或新确认在最终状态已不适用，整个批次 INVALID_STATE 回滚，不能报成功后留下刚确认即失效的记录。
- 节点拆分不传播父级权重给子节点；移动不修改权重数值；任何失效不自动取消节点。
- 失效与替代保留历史记录，closeReason、closedRevision 可定位发生它的批次；审计中的节点修改/新提案解释原因，不新增未经调用者提供的虚假 user 输入。

## 新增读取接口

### `ProjectStore.workload(nodeId)`

严格校验 ID；节点不存在 NOT_FOUND。返回恰好：

```js
{ nodeId, proposal, confirmed, effectivePoints }
```

proposal 是该节点**最新登记**的提案，不论其是否已关闭；confirmed 是当前仍为 confirmed 且适用的正式提案，否则 null；effectivePoints 为 confirmed.points，否则 null。新 pending 不隐藏旧正式权重。没有提案时两个提案字段与点数都是 null。读取再次核对叶子、非取消及 scope，不能让旧客户端或非本 API 写入的过时范围获得有效权重；不在查询中修补存储。

每个非 null 提案恰好包含：

```js
{
  id, nodeId, points, rationale, scope: { title, description, acceptance },
  state, // proposed | confirmed | superseded | revoked | invalidated
  proposedRevision, answerInputId, confirmedRevision,
  closedRevision, closeReason, closeInputId
}
```

初始 answerInputId、confirmedRevision、closedRevision、closeReason、closeInputId 均为 null。确认保留原提案数据；被关闭后保留已有确认来源。

关闭时 closedRevision 为当前项目批次 revision：superseded 的 closeReason=`superseded`、closeInputId=null；invalidated 使用上节原因、closeInputId=null；revoked 使用用户 reason 和 inputId。未关闭的记录关闭字段均为 null。历史操作通过既有 history 分页读取；本增量不增加全量历史快照重建 API。

### `ProjectStore.progress({rootId=null}={})`

参数检查同 tree，仅允许 rootId；根不存在 NOT_FOUND。显式根返回该子树统计，无根返回森林统计。分类不隐式决定是否计权，计划树中叶子就是待估计任务。不得仅计算当前 visible brief 的部分节点。

返回恰好：

```js
{
  projectId, revision, rootId,
  status, // ready | missing_weights | empty | scope_conflict
  totalPoints, completedPoints, percentage,
  knownTotalPoints, knownCompletedPoints,
  includedLeafIds, cancelledLeafIds, missingWeightIds, scopeConflictIds
}
```

- 数组按 ID 排序，无重复。叶子划分为：自身 cancelled → cancelledLeafIds；非取消但有 cancelled 祖先 → scopeConflictIds；其余 → includedLeafIds。取消祖先检查须包括 rootId 之外的祖先，不能用子树查询绕过。三个数组划分全部选中叶子。
- **不推断级联取消**。范围冲突不自动改节点；输出 scope_conflict 诊断，等待调用者明确处置。
- missingWeightIds 是 includedLeafIds 中没有当前有效 confirmed 权重的项。候选、失效/撤销估计、父级旧权重均不能补缺项。
- knownTotalPoints 只累加 includedLeafIds 中有效确认权重；knownCompletedPoints 只累加其中 done 项。unfinished 不给部分分值。两者明确为已知范围，不冒充总项目数据。
- status 优先顺序：有范围冲突 → scope_conflict；否则有缺项 → missing_weights；否则 includedLeafIds 为空 → empty；其余 ready。
- ready：totalPoints=knownTotalPoints、completedPoints=knownCompletedPoints、percentage=完成/总量×100，四舍五入到小数点后2位（数字，不是字符串）。保留点数以便复核，不仅给百分比。
- missing_weights / scope_conflict：totalPoints、completedPoints、percentage 均 null；已知范围数值仍可显示。
- empty：总/完成点数为0、percentage=null，不能伪造0%/100%。空项目、全取消同理。
- 累计点数必须保持安全整数，溢出 INVALID_STATE；不得 NaN/Infinity。查询不改变状态、权重或 revision。

### CLI

新增 `workload --project ROOT --id NODE_ID` 与 `progress --project ROOT [--root NODE_ID]`。写入仍用 apply JSON。严格参数、单行 JSON、错误码/退出码及 help 不加载 sqlite 保持原契约。关闭后新实例方法同样 CLOSED。

## 独立验收重点

1. 既有62项完全不退化；无扩展查询不新增表/文件，旧项目/共库/runtime/unrelated 数据无损。
2. 1/2/3/5/8与非法类型、未知字段、访问器/稀疏数组拒绝；首次提案失败不留下DDL，来源和ID严格。
3. 未确认不计权；新候选保留旧正式值；替代、旧候选确认、重复确认、撤销及历史来源。
4. 叶子/父级去重、done计入/其他状态不计入、取消排除、缺项、空项目、全取消和小数舍入。
5. 所有失效条件、正常状态/移动不失效、恢复不重启旧权重、同批最终状态、刚确认后改变范围整批回滚。
6. cancelled 祖先冲突（含子树外祖先），不偷偷取消后代或输出完整百分比。
7. 写入/版本/审计/DDL回滚、stale revision与多进程竞争；多SELECT WAL一致快照及异常后事务清理。
8. 可选扩展残缺/未来版本（含已打开连接）拒绝不降级；严格CLI参数/敏感未知字段不泄露；空格/中文路径。
9. 测试只操作临时项目，明确合成 user 输入，回收目录和进程，有超时。不得写真实项目库、改需求契约或污染既有独立测试来求通过。

## 分工、命令与阻塞上报

- 实现 sol 只可写：`src/project-validation.js`、`src/project-store.js`、`src/project-cli.js`、可选新文件 `src/workload.js`、`test/workload.test.js`。
- 独立测试 sol 只可写：`test/workload-acceptance.test.js`、`.pm/reviews/workload-test.md`。先按契约编写；只有实现完成后的实跑能作为最终验收。
- 主智能体负责本契约、其他文档、真实自管理数据、最终验收及 Git。不得子委派、联网/安装依赖、改宿主设置、访问密钥或 commit/push。
- 命令：`node --test test/workload.test.js` / `node --test test/workload-acceptance.test.js`、`npm test`、`node --check` 修改的JS、`git diff --check`。实现者可运行独立测试但不可改；所有旧测试不可改。
- 各子任务输出：文件、实际命令/计数、失败断言及修复、未完成边界。接口冲突或无法满足的约束立即说明，不能自行更改契约、降低测试或伪报完成。
