# 任务所属PR的默认合并规则

用户已要求PR无遗留问题后自动合并。此常设授权仅适用于当前已授权仓库任务中创建或明确交给主智能体的PR。

| 不包含 | 说明 |
| --- | --- |
| 其它PR | 不授权发现或合并无关PR |
| 其它动作 | 不授权访问其它仓库、提交、push、开PR或扩大平台权限 |
| 优先规则 | 只读、“不要合并”或更严格的项目规则优先 |
| 子智能体 | 仍禁止合并 |

## 资格：执行前核实

当前PR修订必须同时满足以下门禁。

| 门禁 | 要求 |
| --- | --- |
| 1 目标 | 核实仓库、PR、目标分支、范围和当前head SHA |
| 1 状态 | PR开放且非Draft；不得为绕过门禁而转ready |
| 2 diff与测试 | 审查实际diff和适用测试证据 |
| 2 CI | 所有适用CI和必需检查完成且成功，证据归属于该PR/head |
| 2 非成功 | pending、cancelled、failed、missing、ambiguous或无法解释的skipped都不算成功 |
| 2 无CI | 确实不适用时，须取得明确接受的替代验证，不把空检查当通过 |
| 3 审查 | 当前修订的必需批准已满足，无changes requested、实质发现或冲突 |
| 3 线程 | 检查摘要或一个批准不能证明所有审查线程已解决 |
| 3 可见性 | 结合[处置指南](triage.md)及保护规则；证据不足即资格未确认 |
| 4 合并方式 | 仓库merge、squash、rebase或queue策略已知且允许 |
| 4 未知方式 | 只问一次，不猜测 |
| 4 禁止绕过 | 不用admin绕过、禁用检查、驳回审查或改权限来取得资格 |
| 5 副作用 | 不触发未授权生产部署或其它独立门禁副作用 |
| 5 配置检查 | 需要时检查工作流或部署配置；生产部署仍须明确授权 |

全部门禁通过后，主智能体无需再次例行询问即可合并。门禁失败或未知时，报告阻塞和下一项有用检查。

继续证据驱动的调查或获准修复；不得在同一未解决条件下重复尝试合并。

## 确定性门禁

将结构化数据传给`node src/git-cli.js merge-gate`。任一门禁为否或未知时，`argv`为`null`。

| gate id | 实现的策略行 | 命令 |
| --- | --- | --- |
| `open-not-draft` | 1 状态 | `node src/git-cli.js merge-gate` |
| `head-reviewed` | 1 目标、2 diff与测试 | `node src/git-cli.js merge-gate` |
| `checks-pass` | 2 CI、2 非成功、2 无CI | `node src/git-cli.js merge-gate` |
| `review-approved` | 3 审查 | `node src/git-cli.js merge-gate` |
| `no-conflict` | 3 审查 | `node src/git-cli.js merge-gate` |
| `threads-resolved` | 3 线程、3 可见性 | `node src/git-cli.js merge-gate` |
| `merge-method` | 4 合并方式、4 未知方式 | `node src/git-cli.js merge-gate` |
| `task-owned` | 1 目标 | `node src/git-cli.js merge-gate` |
| `no-gated-deploy` | 5 副作用、5 配置检查 | `node src/git-cli.js merge-gate` |

## GitHub执行

对获准目标，使用`gh pr view`和`gh pr checks`取得当前数据。变更前立即重查head，并用`--match-head-commit`防止合并未审修订。

仅在squash是已确定策略时使用：

```sh
gh pr merge "$pr" -R "$repo" --squash --match-head-commit "$reviewed_sha"
```

| 情形 | 规则 |
| --- | --- |
| 其它策略 | 按已确定的merge或rebase方式执行 |
| merge queue | 按要求进入队列，不绕过 |
| 队列或auto-merge | 注册后仍是等待工作，不等于已合并 |
| 修订变化 | 旧核验失效，重新核实 |
| 删除分支 | 需要单独授权 |

回读结果，例如：

```sh
gh pr view "$pr" -R "$repo" --json state,mergedAt,mergeCommit,url
```

报告实际状态、URL和可用的merge SHA。回读失败或无法确认时如实说明，不仅凭合并请求推断成功。

此规则是行为规则，不是无人值守合并机器人或有写权限的工作流。

Gitea与GitLab预览不会因此获得未核实的合并能力。没有已核实路径时，报告缺失前提。

## 规则复核场景

| 情形 | 决定 |
| --- | --- |
| 任务所属、非Draft、当前检查和批准通过、squash已知、无门禁部署 | 无需再次例行确认，合并已审SHA并回读结果 |
| 检查等待或必需检查未知 | 有限等待或报告受阻；不合并 |
| “只审查，不合并” | 即使门禁全通过也保持只读 |
| 审查后head变化，或有未解决发现 | 重新评估新修订；不使用旧SHA合并 |
| Draft、无关PR、方式未知或生产部署未授权 | 停在对应门禁，请求具体缺失决定 |
