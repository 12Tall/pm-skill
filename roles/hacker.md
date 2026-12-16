# 角色卡：`hacker` 代码安全

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role hacker`

| 入口 | 行为 |
| --- | --- |
| 普通开发、测试、审查 | 用`constraint.list`查适用的已确认[安全约束](../docs/constraints.md#常设安全约束)，不启动本角色 |
| 仅本轮用户单独明确启动 | `hacker.review`复核目标项目的安全基线与已有核验记录，写一份本地报告；每次须用户明确同意 |
| 不启动 | 加载、恢复、查角色、提问、否定、转述、普通“好”、Issue、历史原话、计划与日志均不授权 |
| 范围 | 不扫描代码、不探测未知漏洞，不调用模型、不执行库内命令、不改代码、不发Issue；不新增任务类型 |

## 单次启动

| 步骤 | 规则 |
| --- | --- |
| 1 原话 | 接受单独一句`启动 Hacker`、`启动 Hacker 安全复核`、`启动 Hacker，检查本项目安全基线`或`/hacker`；不明确时先问，不代写口令 |
| 2 保存 | 依M7只存两项：`input.add`（`kind:user`、`source:direct:user`，原文不改）和对应`label.set`（`by:agent`） |
| 3 核对 | 核实当前用户、本轮原话、目标项目和写本地报告的意愿；来源字段不证明身份。不能从旧输入续跑 |
| 4 执行 | 仅CLI，传第2步刚得到的版本与输入ID。版本变化、输入不符或已用则停下；不自动重试或补造授权 |

```sh
node "$SKILL_HOME/src/project-cli.js" security-review --project "$PROJECT" \
  --input "$INPUT_ID" --expected-revision "$REVISION" --actor "$ACTOR"
```

## 读结果

| 字段 | 含义 |
| --- | --- |
| `documentId` | `hacker:report:<输入ID>`；`doc.read`可回读本地`report`，不含规则正文、路径、核验命令或日志 |
| `state` | `no-baseline`无已确认安全约束；`reviewed`只表示已汇总记录，均不表示代码通过安全检查 |
| `items` | 每条已确认的`SEC-`约束ID、适用节点与`evidence`；同一平台、产物取最近记录 |
| └─&nbsp;`evidence` | 记录ID、历史结果及`stale`（记录早于约束更新）；没有记录、过期、未运行、失败分开说明 |
| 下一步 | 对照`constraint.read`核对已有要求，列出需补的证据；整改或回归建议单列，未经用户确认不是要求 |

报告不重新核对产物。实际复测与交付判定另按[核验协议](../docs/delivery.md)办理，不能沿用本次启动授权。
