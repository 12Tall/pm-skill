# 三档计划建议

[返回`pm`角色卡](../roles/pm.md)

## 使用

```sh
node src/plan-tier-cli.js suggest --project /absolute/project
node src/plan-tier-cli.js suggest --project /absolute/project --base origin/main
```

工具只读取Git并给出建议，不写计划库。最终档位由用户决定。

| 输入 | 统计范围 |
| --- | --- |
| 无`--base` | 相对`HEAD`的工作区改动，含未跟踪文件 |
| 有`--base` | `REF...HEAD`已提交改动，加工作区改动 |

## 判定

| 档位 | 条件 |
| --- | --- |
| `light` | 文件≤3、增删行≤100、无高风险命中 |
| `strict` | 有高风险命中，或文件>20，或增删行>800 |
| `standard` | 其它情况 |

| 高风险来源 | 内容 |
| --- | --- |
| 路径 | `.pm/`、`migration`、`schema`、`backup`、`restore`、工作流、`release` |
| 改动行 | `rmSync`、`unlink`、SQL删除、`rename`、`chmod`、`process.kill`、`--force` |

## 档位约束

| 档位 | 节点与审查 | 交付核验 | 数据保护 |
| --- | --- | --- | --- |
| `light` | 一个含验收条件的叶子；1轮审查 | 有约束才核验 | 不变 |
| `standard` | 按现状 | 关键约束核验 | 不变 |
| `strict` | 拆到可独立验收；中高级修复必复审 | 每条约束核验，交付前报告 | 不变 |

数据保护始终包括：风险改动前备份；不上传计划库；删除与推送须同意。
