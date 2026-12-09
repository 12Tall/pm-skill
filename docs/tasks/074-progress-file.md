# T-074：生成并随仓库提交进度快照PROGRESS.md

来源：`U-PROGRESS-IN-REPO`、`U-PROGRESS-OK`；计划项`E-PROGRESS-FILE`；先完成T-073。

```mermaid
flowchart LR
  D[("计划库：唯一真源，不上传")] -->|只读| C["progress-cli.js"] --> F["PROGRESS.md"] -->|交付前由主智能体提交| G[GitHub]
```

## 1. 命令

```sh
node src/progress-cli.js write --project ROOT [--out FILE]
node src/progress-cli.js check --project ROOT [--out FILE]
node src/progress-cli.js --help
```

| 命令 | 行为 |
| --- | --- |
| `write` | 写`FILE`，默认`ROOT/PROGRESS.md`；相对路径按当前目录；输出`{"out","revision","changed","bytes"}`，内容相同则不重写，`changed:false` |
| `check` | 只读；相同输出`{"out","revision","current":true}`并退出0；不同或没有文件为`current:false`并退出2 |
| 错误 | 同仓库其它CLI：`{"error":{"code","message"}}`，退出1 |

| 写入保护 | 规则 |
| --- | --- |
| 已有文件 | 第一行是本工具标记才覆盖，否则`FILE_EXISTS`，不改动 |
| 目标或其上级目录是符号链接、目标不是普通文件、目标在`.pm/`内 | `UNSAFE_PATH` |
| 写法 | 同目录临时文件再一次改名；失败不留临时文件，原文件不变 |
| Git | 不运行commit/push，不改`.gitignore` |

## 2. 内容

UTF-8、LF、末尾一个换行。同一计划版本两次生成逐字节相同：不含生成时刻。

| 顺序 | 内容 |
| --- | --- |
| 1 | 标记行`<!-- pm-skill progress v1: generated, do not edit -->` |
| 2 | `# 进度`与一行说明：由计划库生成的快照，不是备份，不要手改 |
| 3 | 汇总表：计划版本、该版本的UTC日期（`YYYY-MM-DD`）、每个根节点的已完成点数/总点数/百分比、各状态的节点数 |
| 4 | `## 未完成`：未完成、未取消的节点及其上级的树形表格；没有则写“无” |
| 5 | `## 全部任务`：全部节点的树形表格 |

| 项 | 规则 |
| --- | --- |
| 树形表格 | 复用现有`tree-table`：任务、状态、点数三列与其转义 |
| 百分比 | 复用现有`progress`计算；缺权重或范围冲突时写`—`，不估算 |
| 一致性 | 全部内容来自同一计划版本；读取中版本变化则重读，3次仍变化→`BUSY` |
| 不得出现 | 节点描述、验收、证据、输入原话、事实、问题、台账、负责人、来源ID、本机路径 |
| 标题里的`@名字` | 生成的Markdown不得在GitHub上触发通知 |

## 3. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/progress-file.md` | 用法、内容与不含的内容；是快照不是备份；仓库公开时标题与Git历史也会公开；记录交付本身会使计划版本比已提交的快照新 |
| `README.md` `SKILL.md` | 能力表各加一行；README“本项目自管理”写明快照与真源的关系 |
| `AGENTS.md` | 只加一条：每次交付提交前由主智能体运行`write`，`PROGRESS.md`随同提交；仍不上传计划库 |

## 4. 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/progress-cli.js` 可新建`src/progress-file.js` `test/progress-file.test.js` 上节文档 |
| 独立测试 | `test/progress-file-acceptance.test.js`：各表各行，只用公开CLI与合成项目；在各字段放入唯一标记文字，核对不得出现的内容 |

不改计划库结构与`tree-table`现有输出。本仓库的`PROGRESS.md`由主智能体生成。不加依赖包。
