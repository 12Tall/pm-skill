# Issue与PR处置

将`repo`设为已核实的`OWNER/REPO`。`--state`、`--label`和`--assignee`可单独或组合使用。

PR状态还接受`merged`。用`review-requested:`搜索限定符查找等待某位审查人的开放PR。

列表受限时须说明。某个筛选结果为空，不代表仓库没有Issue或PR。

```sh
gh issue list -R "$repo" --state open --label "$label" --assignee "$login" --limit 30
gh pr list -R "$repo" --state open --label "$label" --assignee "$login" --limit 30
gh pr list -R "$repo" --state open --search "review-requested:$login" --limit 30
```

## 审查与检查摘要

```sh
gh pr view "$pr" -R "$repo" --json url,isDraft,reviewDecision,reviews,headRefOid
gh pr view "$pr" -R "$repo" --comments
gh pr checks "$pr" -R "$repo" --json name,state,bucket,link
```

| 主题 | 规则 |
| --- | --- |
| 审查结论 | 总体`reviewDecision`与各审查人反馈分开报告 |
| 无结论 | 明确写无结论，不推定已批准 |
| 行内线程 | 可用时查看PR的Files changed；`--comments`不能证明线程已解决 |
| 检查分类 | 分开报告通过、等待、失败和缺失 |
| 失败检查 | 按[Actions诊断](actions.md#诊断pr最新检查)处理 |

## 明确要求的更新

先查当前目标、负责人和标签。不自动创建未知标签，也不改其它负责人。审查请求不等于指派。

```sh
gh issue edit "$issue" -R "$repo" --add-label "$label" --add-assignee "$login"
gh pr edit "$pr" -R "$repo" --add-label "$label" --add-assignee "$login"
gh pr edit "$pr" -R "$repo" --add-reviewer "$login"
gh issue comment "$issue" -R "$repo" --body "$body"
gh pr comment "$pr" -R "$repo" --body "$body"
```

| 规则 | 要求 |
| --- | --- |
| flags | 只使用所请求更新需要的flags |
| 结果 | 报告实际变化及链接 |
| 只读边界 | 处置或摘要请求本身只读，不授权更新 |
