# 仓库进度快照

`progress-cli.js`把计划库当前版本生成为可随仓库提交的`PROGRESS.md`。计划库仍是唯一真源；快照不是数据库备份，也不能写回计划库。

```mermaid
flowchart LR
  D[("项目/.pm/project.sqlite\n唯一真源，不提交")] -->|只读| C[progress-cli.js]
  C --> P[PROGRESS.md]
  P -->|随交付提交| G[Git仓库]
```

## 使用

```sh
node src/progress-cli.js write --project /path/to/project
node src/progress-cli.js write --project /path/to/project --out STATUS.md
node src/progress-cli.js write --project /path/to/project --html-dir delivery
node src/progress-cli.js check --project /path/to/project
node src/progress-cli.js check --project /path/to/project --out STATUS.md
node src/progress-cli.js check --project /path/to/project --html-dir delivery
node src/progress-cli.js show --project /path/to/project
node src/progress-cli.js --help
```

| 命令 | 结果 | 退出码 |
| --- | --- | ---: |
| `write` | 默认写`ROOT/PROGRESS.md`；内容相同不重写；输出`out`、`revision`、`changed`、`bytes` | 0 |
| `check` | 文件与当前计划版本生成内容相同则`current:true` | 0 |
| `check` | 文件不存在或内容不同则`current:false`，不修改文件 | 2 |
| `show` | 技能加载时用：输出实时摘要；不含文件说明与`## 全部任务`；只读；不接受`--out` | 0 |
| `write --html-dir DIR` | 同步写两张网页；使用计划更新时间，字节确定；计划页无详情，适合公开仓库 | 0 |
| `check --html-dir DIR` | 重新渲染并逐字节比较两张网页；任一文件过期时`current:false` | 0或2 |
| 错误 | 标准错误输出`{"error":{"code","message"}}` | 1 |

两张网页使用同一计划版本的更新时间作为生成时刻。相同机器、时区和计划版本会生成相同字节。

显式`--out`的相对路径按命令运行时的当前目录解析。输出路径及返回的`out`是解析后的绝对路径。

## 文件内容

| 顺序 | 内容 |
| ---: | --- |
| 1 | 工具标记与`# 进度`说明 |
| 2 | 计划版本及该版本的UTC日期 |
| 3 | 每个根节点的已完成点数、总点数、百分比 |
| 4 | 五种节点状态的数量 |
| 5 | 按需显示`## 没有百分比的原因` |
| 6 | `## 未完成`：未完成、未取消节点及其上级 |
| 7 | `## 全部任务`：完整计划树 |

两张任务表都使用“任务、状态、点数”树形表格。百分比沿用计划库的加权进度规则；缺权重、范围冲突或空范围时显示`—`，不补值、不估算。标题中的`@名字`会被处理，避免提交到GitHub后触发通知。

### 没有百分比的原因

至少一个根节点缺已确认权重或存在范围冲突时，摘要表后显示原因表。`show`与写入文件使用相同内容。

| 列 | 内容 |
| --- | --- |
| 根节点 | 根标题；使用与其它表格相同的Markdown转义和提及中和 |
| 原因 | `缺已确认权重`或`范围冲突` |
| 叶子数 | 缺权重叶子数或范围冲突叶子数；右对齐 |
| 下一步 | 缺权重时先提案再由用户确认；冲突时取消冲突叶子或恢复已取消祖先 |

| 合格根节点数 | 显示规则 |
| ---: | --- |
| 不超过10 | 按计划顺序显示全部根节点；生成字节与未设上限时相同 |
| 超过10 | 显示前10个，再显示一行`其余N个根节点` |

汇总行按`缺已确认权重`、`范围冲突`的固定顺序合并剩余原因。叶子数是剩余根节点叶子数之和。

汇总行的下一步是逐个运行`project-cli progress --root ID`查看。原因表仍使用原有转义，叶子数列右对齐。

只有`ready`或`empty`根节点时不显示本节，生成字节不变。原因表不增加计划库查询，也不进入HTML视图。

文件固定为UTF-8、LF、末尾一个换行，不含生成时刻；同一计划版本重复生成的字节相同。

## 不包含的内容

| 不包含 | 说明 |
| --- | --- |
| 节点详情 | 描述、验收条件、证据 |
| 需求记录 | 输入原话、事实、问题、来源ID |
| 管理扩展 | 台账、负责人 |
| 本机信息 | 项目路径、数据库路径 |

节点标题和状态会进入快照。仓库公开时，标题、状态、点数以及Git历史中的旧快照也会公开；提交前仍须检查是否适合公开。

## 写入保护

| 情形 | 处理 |
| --- | --- |
| 已有文件首行不是工具标记 | `FILE_EXISTS`，不覆盖 |
| 目标或任一上级目录是符号链接、目标不是普通文件、目标位于`.pm/`内 | `UNSAFE_PATH` |
| 内容相同 | `changed:false`，不重写 |
| 内容变化 | 在同目录写临时文件，再一次改名替换；失败清理临时文件 |

工具不运行Git命令，不修改`.gitignore`，也不提交计划库。

## 快照与交付版本

```text
写 PROGRESS.md（版本 N） ─► 提交代码与快照 ─► 在计划库记录交付（版本 N+1）
```

记录交付本身会增加计划版本，因此计划库可能立即比刚提交的快照更新。这不把快照变成真源；下一次交付提交前重新运行`write`即可。需要保存、迁移或恢复完整计划时使用[备份与恢复](backup.md)，不能用`PROGRESS.md`代替。
