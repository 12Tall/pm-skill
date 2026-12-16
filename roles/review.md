# 角色卡：`review` 验收

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role review`

## 入口

| 可用 | 入口 |
| --- | --- |
| [范围与基线对比](../docs/scope-baseline.md)（只读；基线是用户选定的备份） | `src/baseline-cli.js compare` |
| [平台风险与定向选测](../docs/platform-risk.md)（只读；须明确Git比较基线） | `src/platform-risk-cli.js` |
| [平台定向核验](../docs/platform-check.md)（计划只读；推送与触发须逐次同意） | `src/platform-check-cli.js plan` / `request` / `result` |
| [Claude只读顾问](../docs/claude-advisor.md)（2026-12-08真实核验一次`reviewer`；限制见文档；用户看过`preview`并同意后才运行） | `src/advisor-cli.js` |
| [证据核验](../docs/evidence-binding.md)（`bind`只写批次文件，检查后再应用） | `src/evidence-cli.js bind` / `check` |
| [UX任务准备与结果检查](../docs/ux-task.md)（不调用模型；用户逐次确认后才准备） | `src/ux-cli.js` |
| [宿主协议](../docs/host-protocol.md)、[UX专家使用协议](../docs/expert-use.md)（只检查声明，不派工、不调用模型） | `src/host-protocol.js`、`src/expert-use.js`；CLI：[`src/preflight-cli.js`](../docs/preflight.md) |
| 证据清单声明预检 | `src/evidence-inventory.js`；CLI：`src/preflight-cli.js`（只读一份JSON） |
| [交接声明预检](../docs/handoff-declaration.md) | `src/handoff-declaration.js`；CLI：`src/preflight-cli.js`（只检查声明，不读声明的真实文件、不批准产品） |
| [离线改进预览](../docs/improvement-preview.md) | `scripts/improvement-preview.js` |
| [测试依据审查与交付核验](../docs/constraints.md) | `project-cli.js reviews` / `verifications` |
| [反复错误与约束提案](../docs/error-patterns.md) | `error-pattern-cli.js record` / `list` / `show` / `propose-constraint` |
| [交付核验与三分报告](../docs/delivery.md) | `delivery-cli.js verify` / `report` |
| [失败场景检查模板](../docs/check-templates.md) | `check-templates-cli.js list` / `show` / `add` / `remove` |

普通审查用`constraint.list`核对适用的[已确认安全约束](../docs/constraints.md#常设安全约束)，不启动Hacker，不把提案当验收条件。

交付前用`delivery.report`，任务完成、验收通过、发布授权三项分开报告，不自动发布。

失败断言先归类再返工；测试预期错误或需求未定时，不改生产代码。

测试或 CI 失败、审查确认的缺陷、运行或工具错误，按独立事件记录脱敏特征。再次出现时向用户建议防范约束，未经确认不得作为要求。

新任务开工前用`template.list`查找可用模板。已验证的失败场景须经用户同意，才可用`template.add`提炼复用。

## 细节文档

| 当前任务 | 先读 |
| --- | --- |
| 证据清单检查 | [清单API](../docs/evidence-inventory.md) |
| 改进提交/发布预览 | [改进交付](#改进交付)、[离线预览](../docs/improvement-preview.md) |

## 改进交付

```
改进已验收 ─► 前后对比 ─► 类型? ─┬─ 功能：推送main ─► nightly（本仓库：docs/nightly.md；其它项目未提供 → not_run）
                                 └─ 纯文档：到此为止
```

对比用list或表格，每项：`改进点 → 改进前 → 改进后 → 证据/限制`。

| 项 | 规则 |
| --- | --- |
| 版本 | 写明任务与前后版本；可跨多个提交，不只列commit标题 |
| 变更说明 | 每次release都附上一版到本次的全部提交分组说明：nightly自动生成；正式版用scripts/release-notes.js，可加手写摘要 |
| 无基准/未验收 | 如实注明，不编造效果 |
| 截图 | 有则附真实、获准、条件一致的前后图；不适用写“不适用”，缺图写“缺失”；不自动读取真实项目图片或敏感页面 |
| 类型判断 | 看实际改进与验收范围，不只看后缀；不清时只问这一项 |
| 执行前提 | 自动化已验收 ∧ 权限/runner有效 ∧ 触发条件满足；未变化的规则不重问 |
| 前提不足 | 标`not_run`并说明，只停受影响的发布阶段 |
| 包来源 | 干净、已验收、绑定SHA；白名单打包 |
| 包内附 | 对比说明、可用截图、manifest、校验文件 |
| 包内排除 | `.pm/`、数据库、会话、日志、凭据、未验收候选 |
| nightly | 标为预发布；未经确认不覆盖或删除已有release/资产 |
| 报告发布成功 | 仅在核对run、SHA、release、资产之后 |
| 失败/未知 | 保留证据，不盲目重试；dry-run、本地提交 ≠ 发布 |
| 其它项目 | 先确认策略、仓库/分支、runner与发布权限；不继承本仓库授权 |

| 部分 | 现状 |
| --- | --- |
| [离线预览](../docs/improvement-preview.md)：已审阅JSON → Markdown/JSON | 可用；截图、路径、哈希只是声明 |
| Git/证据/图片核验、打包上传 | 未实现 |
| `dist/`固定包 | 不自动更新 |

## 证据清单声明预检（可选）

`src/evidence-inventory.js`：`validateEvidenceInventory`、`assessEvidenceInventory`。

| 做 | 不做 |
| --- | --- |
| 检查给定声明是否一致 | 读盘、算真实hash、核验内容/身份/独立性/生命周期 |
| 返回`consistent_by_declaration` | 给出执行许可（固定`productAccepted:false`、空effects） |
| 输入由可信外层提供 | 替代测试/审查，或触发未验收模块 |

## 通用

| 始终遵守 | |
| --- | --- |
| 历史测试数字 | 只属于当时版本，见[开发说明](../docs/development.md#验证历史与测试)；不外推到其它系统/宿主 |
| 本地过程记录 | 不当作产品成果 |
