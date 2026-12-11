# 计划范围与基线对比

拿一个[备份](backup.md)当基线，看计划范围后来变了什么。只读，不改任何计划库。

```mermaid
flowchart LR
  B["当时的备份"] --> C{compare} --> O["新增 · 移除 · 取消 · 恢复 · 修改 · 完成 · 点数变化"]
  D[("现在的计划")] --> C
```

```sh
SK=/绝对路径/pm-skill/src
node $SK/backup-cli.js   backup  --project /绝对路径/我的项目 --out /路径/baseline.sqlite   # 定基线时
node $SK/baseline-cli.js compare --project /绝对路径/我的项目 --baseline /路径/baseline.sqlite  # 之后随时
```

只看一个分支：加`--root 节点ID`。

| 字段 | 含义 |
| --- | --- |
| `baseline` `current` | 各自的叶子数、已知点数、缺点数的叶子数（不含已取消） |
| `added` `removed` | 新增、移除的任务；`elsewhere: true`表示是从别的分支移入或移出 |
| `changed` | 哪些字段变了；不输出新旧全文；取消一个有点数的任务也会列出`points` |
| `cancelled` `restored` `completed` | 取消、恢复、完成的任务 |
| `pointsDelta` | 点数增减；任一侧有缺点数的叶子就是`null`，不推算 |

| 错误 | 处理 |
| --- | --- |
| `PROJECT_MISMATCH` | 备份属于另一个项目 |
| `BASELINE_NEWER` | 备份比当前计划还新，检查是否恢复过旧库 |
| `INVALID_BACKUP` | 见[备份的错误表](backup.md#错误) |

| 输出边界 | 规则 |
| --- | --- |
| 完成日期 | 不预测 |
| 变化是否合理 | 不判断 |
| 任务标题 | 输出包含；分享前先看一遍 |

| 验证 | 入口 |
| --- | --- |
| 契约 | [T-044][h-044-scope-baseline] |
| 测试 | `node --test test/scope-baseline.test.js test/scope-baseline-acceptance.test.js` |

[h-044-scope-baseline]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/044-scope-baseline.md
