# HTML任务视图

把计划树导出为一个离线、只读的网页。

```mermaid
flowchart LR
  DB[("项目/.pm/project.sqlite")] -->|只读| E["html-cli.js export"] --> F["plan.html"] --> B[浏览器打开]
```

```sh
node /绝对路径/pm-skill/src/html-cli.js export --project /绝对路径/我的项目
```

| 想要 | 选项 |
| --- | --- |
| 换位置 | `--out /路径/plan.html`（默认`<项目>/.pm/plan.html`） |
| 只导出一个分支 | `--root 节点ID` |
| 给别人看，不带说明、验收、证据和问题 | `--no-details` |
| 更新页面 | 再运行一次；页面不会自动刷新 |

## 页面

```text
项目名 · 目标 · 版本 · 生成时间
进度（点数齐全时才有百分比）   叶子状态 [██ 完成|█ 进行中|█ 受阻|░░ 计划中]
搜索 · 分类 · 状态 · 仅未完成 · 全部展开/收起 · 清除
▾ 父任务      ○ 计划中   分类   3 / 12 个叶子完成   ▸ 详情
  ├ 子任务    ✓ 已完成   分类   3 点                ▸ 详情
```

| 项 | 说明 |
| --- | --- |
| 详情 | 点任务行的“详情”；父任务先展开 |
| 筛选 | 保留命中任务的上级路径；不改变上方进度 |
| 树的层级 | 分组，不是依赖顺序 |
| 没有百分比 | 有叶子缺少确认点数，见[工作量](workload.md) |
| 主题、打印 | 跟随系统浅色/深色；打印为完整展开的树，大项目会有很多页 |
| JavaScript关闭 | 仍可阅读，没有筛选 |

## 结果

| 输出字段 | 含义 |
| --- | --- |
| `out` `bytes` `nodes` `revision` | 文件、大小、节点数、计划版本 |
| `details` | 是否包含详情 |
| `gitIgnored` | `false`：文件可能被提交到Git；`null`：不在Git仓库 |

| 错误 | 处理 |
| --- | --- |
| `OUTPUT_EXISTS` | 目标不是本工具生成的文件，换一个`--out` |
| `NOT_INITIALIZED` | 项目未建档，见[上手指南](getting-started.md) |
| `NOT_FOUND` | `--root`不存在 |
| `INVALID_ARGUMENT` | 选项不对，或输出路径不安全（符号链接、硬链接、目录不存在） |

## 分享前

| 文件里有 | `--no-details`后 |
| --- | --- |
| 项目名、目标、任务标题、ID、分类、状态、点数 | 仍然有 |
| 说明、验收、证据、来源ID、问题 | 没有 |
| 用户原话全文、事实、审计、运行配置、数据库路径 | 从不包含（文字中自己写入的除外） |

页面不联网、不保存数据、不能修改计划。筛选只是隐藏，不是权限控制。

## 范围

| 视图 | 状态 |
| --- | --- |
| 任务树 | 可用 |
| 仓库结构 | 可用，见[HTML仓库视图](repo-view.md) |
| 数据库ER | [数据库ER网页](er-view.md) |
| 甘特 | [甘特网页](gantt-view.md) |

契约：[T-030](tasks/030-html-task-view.md)。测试：

```sh
node --test test/html-view.test.js test/html-view-acceptance.test.js test/html-cli-acceptance.test.js
```
