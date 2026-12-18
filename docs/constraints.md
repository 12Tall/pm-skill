[← pm角色卡](../roles/pm.md)

# 产品约束、测试审查与交付核验

```mermaid
flowchart LR
  I["用户输入"] --> C["产品约束"]
  C --> N["适用节点"]
  C --> V["交付核验"]
  N --> R["测试依据审查 / 失败归因"]
```

## 表结构

| 表 | 内容 |
| --- | --- |
| `pm_project_constraint_schema` | 扩展版本；当前为1 |
| `pm_project_constraint_items` | 约束正文、范围、禁止行为、验证方法、状态与来源 |
| `pm_project_constraint_nodes` | 约束与计划节点的多对多关联 |
| `pm_project_constraint_reviews` | 测试依据审查与失败归因 |
| `pm_project_constraint_review_links` | 审查关联的约束与输入 |
| `pm_project_constraint_verifications` | 只追加的交付核验记录 |

| 通用规则 | 内容 |
| --- | --- |
| ID | 使用项目实体ID规则 |
| 标题 | 去首尾空白后1–200码点 |
| 其它文本 | 去首尾空白后1–4000码点 |
| 可空文本 | `evidence`、`details`可为空串 |
| 惰性表 | 查询旧库返回空列表；首次成功写入相关op时建表 |
| 原子性 | 同一`apply`批次任一项失败，扩展建表与数据全部回滚 |

## 变更op

| op | 必填 | 可选 |
| --- | --- | --- |
| `constraint.add` | `id title rule scope forbidden verification status sourceInputId` | `confirmedInputId nodeIds` |
| `constraint.update` | `id patch` | patch见下表 |
| `review.add` | `id nodeId test assertion classification decision` | `constraintIds inputIds platform failureSha evidence` |
| `review.update` | `id patch` | patch见下表 |
| `verification.add` | `id constraintId artifact method result platform executor` | `nodeId artifactSha256 exitCode sha details` |

| 组合规则 | 约束 |
| --- | --- |
| 确认约束 | `status=confirmed`须同时引用`kind=user`的`confirmedInputId` |
| 提议约束 | `status=proposed`不得带`confirmedInputId` |
| 已确认正文变化 | 自动回到`proposed`并清除确认；同patch新确认可保持`confirmed` |
| 已退役约束 | 只能改回`proposed` |
| 实现缺陷 | `implementation-defect`配`fix-implementation` |
| 环境问题 | `environment`配`fix-environment` |
| 测试预期错误 / 需求未定 | 只配`fix-test`或`ask-user` |
| 解决审查 | `state=resolved`时`evidence`须非空；之后只能补证据 |
| 通过核验 | `result=pass`须有SHA-256摘要与整数退出码，且只能由[`delivery.verify`](delivery.md)实际运行后记录；普通批次（`plan.apply`）记pass→`INVALID_STATE` |
| 核验生命周期 | 只追加；没有update或delete op |

`constraint.update.patch`可含：

| 字段 | 内容 |
| --- | --- |
| 文本 | `title rule scope forbidden verification` |
| 状态 | `status confirmedInputId` |
| 关联 | `nodeIds` |

`review.update.patch`可含：

| 字段 | 内容 |
| --- | --- |
| 归因 | `classification decision` |
| 关闭 | `state: "resolved"` |
| 证据 | `fixSha evidence platform` |

## 常设安全约束

| 项 | 规则 |
| --- | --- |
| 登记 | 复用`constraint.add`，大写`SEC-`前缀标识安全项，如`SEC-LOG`。不从正文或任务名称推断，不自动重命名旧记录 |
| 生效 | 用户确认后才设`confirmed`。提案、已退役项和复核建议均不生效；启动复核不等于确认约束 |
| 范围 | `nodeIds`为空则全项目；非空时仅指定节点及其后代。正文的`scope`说明业务边界，不按文本猜节点 |
| 更新 | 安全项改`nodeIds`或`title`也按正文变更处理；不能用原确认扩大到全项目 |
| 开发、测试、审查 | `constraints --project ROOT --status confirmed --node ID`；无节点时省略`--node`并按范围核对。遵守适用约束，不执行库内文本 |
| 加载与恢复 | 宿主守卫只提醒查`constraint.list`，不把约束正文加入系统提示。无守卫时按技能规则查询；提醒不能保证模型执行 |
| 专项 | [Hacker](../roles/hacker.md)仅按本轮明确要求复核基线，或执行[改动逻辑审核](hacker-logic-review.md)。不是持续前置条件 |

## 查询

| 命令 | 输出 |
| --- | --- |
| `constraints --project ROOT [--status S] [--node ID]` | 约束列表；节点筛选含祖先与已确认的全局安全约束 |
| `constraint --project ROOT --id ID` | 单条约束及每个平台最新核验 |
| `reviews --project ROOT [--node ID] [--state open\|resolved]` | 审查列表及约束、输入关联 |
| `verifications --project ROOT [--constraint ID] [--node ID]` | 按创建revision升序的核验列表 |

## 派工中的使用

派工提示与门禁见[产品约束与测试依据](node-dispatch.md#产品约束与测试依据)。
跨平台失败的归因、复测、回归与关闭见[失败归因与关闭](platform-check.md#失败归因与关闭)。

```mermaid
flowchart LR
  F["测试或验收失败"] --> A["review.add：记录断言、分类、决定与来源"]
  A --> D{决定}
  D -->|fix-implementation| I["派实现返工"]
  D -->|fix-test| T["只派test/review修正测试"]
  D -->|fix-environment| E["修复环境"]
  D -->|ask-user| U["暂停本节点并询问用户"]
```

| 步骤 | 规则 |
| --- | --- |
| 失败 | 先用`review.add`关联需求输入或已确认约束，不直接返工 |
| 归类 | 区分实现缺陷、测试预期错误、需求未定与环境故障 |
| 决定 | 按审查决定派工；`ask-user`先取得用户答案 |
| 冲突 | 测试要求与已确认约束冲突且无依据时，不改生产代码迁就，也不静默放宽测试 |
| 范围 | 门禁只暂停审查所属节点；其它节点继续 |

## 示例

### 约束

```json
{"op":"constraint.add","id":"C-PRESERVE-FILES","title":"保留用户文件","rule":"失败或取消不得改变用户已有文件","scope":"所有会写项目文件的任务","forbidden":"失败后保留半成品或覆盖原文件","verification":"比较执行前后文件摘要","status":"confirmed","sourceInputId":"U-RULE","confirmedInputId":"U-RULE","nodeIds":["DELIVERY"]}
```

### 测试依据审查

```json
{"op":"review.add","id":"R-WRONG-EXPECTATION","nodeId":"TEST","test":"取消场景测试","assertion":"取消后必须删除用户原文件","classification":"test-expectation-wrong","decision":"fix-test","constraintIds":["C-PRESERVE-FILES"],"inputIds":["U-RULE"],"evidence":"断言与已确认约束相反"}
```

### 带摘要的通过核验（由`delivery.verify`写入，普通批次不能提交）

```json
{"op":"verification.add","id":"V-LINUX-1","constraintId":"C-PRESERVE-FILES","nodeId":"DELIVERY","artifact":"test-output.txt","artifactSha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","method":"node --test test/delivery.test.js","exitCode":0,"result":"pass","platform":"linux-x64","executor":"local-node","details":"取消与失败场景均通过"}
```
