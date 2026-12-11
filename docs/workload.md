# 工作量确认与加权进度

$$\text{percentage} = \frac{\sum_{\text{done叶子}} p}{\sum_{\text{未取消叶子}} p} \times 100 \qquad p \in \{1,2,3,5,8\}$$

```
GROUP（不赋权，只汇总）
├── A  2点  done       ┐
├── B  3点  planned    ├─►  2 / (2+3) = 40%
└── C       cancelled  ┘    C不计入
```

| 口径 | |
| --- | --- |
| 计权 | 仅叶子；点数是相对规模，不是工时 |
| 完成 | 验收通过且`done` |
| 8点 | 建议拆分，代码不禁止 |
| 其它项目 | 先确认口径；不继承本仓库的批准、估计或问题ID；无其它算法可选 |

## 提案 → 用户确认 → 查询

```mermaid
flowchart LR
  A["核对叶子范围与验收条件"] --> P["workload.propose<br/>点数 + 理由"] --> S[展示给用户] --> U["input.add kind=user<br/>真实答复"]
  U -->|同意该候选| C[workload.confirm]
  U -->|不同意| P
  C --> Q["workload / progress"]
  C -.用户撤回.-> R[workload.revoke]
```

写入用`apply`批次（[格式](project-database.md#原子变更批次)，[完整字段][h-003-weighted-progress]）。以下ID与内容须替换，不是真实批准：

```jsonl
{"op":"workload.propose","id":"W-EXAMPLE","nodeId":"TASK-EXAMPLE","points":3,"rationale":"相对工作量建议，说明实现、测试及联调范围"}
{"op":"workload.confirm","id":"W-EXAMPLE","inputId":"U-REAL-ANSWER"}
{"op":"workload.revoke","id":"W-EXAMPLE","inputId":"U-REAL-REVOCATION","reason":"实际撤销原因"}
```

| 操作 | 效果 |
| --- | --- |
| propose | 只存候选，不产生权重 |
| confirm | 成为正式权重；可与来源输入同批 |
| revoke | 撤销估计，不取消任务；不恢复更旧估计 |

| 代码检查 | 执行者检查 |
| --- | --- |
| 候选ID、生命周期、user来源、范围一致、revision | 用户到底同意了什么；不把模型或工具输出改标为user |

```sh
node src/project-cli.js workload --project /path/to/project --id TASK-EXAMPLE
node src/project-cli.js progress --project /path/to/project
node src/project-cli.js progress --project /path/to/project --root GROUP-EXAMPLE
```

| `workload`字段 | 含义 |
| --- | --- |
| `proposal` | 最新候选（可能已关闭） |
| `confirmed` | 当前有效的正式估计 |
| `effectivePoints` | 当前计入的点数 |

新候选不顶替旧正式值；撤销新候选也不影响它。历史用`history`追溯。

## 进度结果

| `status` | 含义 | total | completed | percentage |
| --- | --- | --- | --- | --- |
| `ready` | 纳入叶子都有有效权重 | 总点数 | done点数 | 四舍五入到2位 |
| `missing_weights` | 有叶子缺权重 | null | null | null |
| `empty` | 没有叶子，或全部取消 | 0 | 0 | null |
| `scope_conflict` | 未取消叶子有已取消祖先 | null | null | null |

```
选中叶子 = includedLeafIds ∪ cancelledLeafIds ∪ scopeConflictIds      missingWeightIds ⊆ includedLeafIds
```

| 易错点 | 规则 |
| --- | --- |
| `knownTotalPoints` `knownCompletedPoints` | 只是已确认部分，**不要相除当项目进度** |
| 缺权重 | 不按0或1补 |
| 取消叶子 | 不计总量与完成；写明原因；不为提高比例而取消 |
| 取消父级 | 不自动取消后代；查子树时也检查上层祖先 |
| 冲突 | 只诊断，不改节点 |
| 拆分 | 完整、不重叠；分类不会排除叶子 |
| 100% | 已登记叶子完成，不等于产品目标全部交付 |
| `brief` | 只有状态数量，没有百分比 |

## 范围变化

| 变化 | 旧估计 |
| --- | --- |
| 标题、描述、验收条件改变 | 失效 |
| 变成父节点 | 失效，权重不分给孩子 |
| 被取消 | 失效 |
| 移动、分类、普通状态、证据、来源、关联问题 | 保留 |
| 同批内改了又改回 | 保留（看批次最终状态） |
| 跨批恢复、取消后重开、重新变叶子 | 不复活，须重新确认 |
| 本批新提案/确认在最终状态已不适用 | 整批拒绝并回滚 |

失效是代码的保守处理，不代表用户同意了新点数。历史与关闭原因保留。

## 可重建合成演示

只用新的临时项目，数据为合成：

```sh
PROJECT="$(mktemp -d /tmp/pm-workload-demo.XXXXXX)"
node src/project-cli.js init --project "$PROJECT" --name '合成演示' --objective '非真实用户批准'
node src/project-cli.js apply --project "$PROJECT" --file examples/workload-demo.json
node src/project-cli.js progress --project "$PROJECT" --root DEMO-ROOT
```

预期：总5点、完成2点、40%（[示例文件](../examples/workload-demo.json)，即开头的图）。结束后自行删除临时项目。

## 存储与限制

| 项 | 规则 |
| --- | --- |
| 位置 | 项目主库，共用项目revision与审计 |
| 扩展表 | `pm_project_workload_schema` v1；首次成功propose时同事务创建，查询不创建 |
| 未来/残缺扩展 | 拒绝，不覆盖 |
| 旧程序 | 不理解扩展，升级后用新API |
| 性能 | 查询扫描节点与估计，无大规模承诺 |
| 溢出 | 有代码保护，未做动态溢出测试 |
| 安全 | 本地审计，不是沙箱 |

验收证据：[T-003报告][h-reports-003-weighted-progress]。

[h-003-weighted-progress]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/003-weighted-progress.md

[h-reports-003-weighted-progress]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/003-weighted-progress.md
