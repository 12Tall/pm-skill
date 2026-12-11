# HTML仓库视图

把一个Git提交的文件结构导出为离线、只读的网页。

```mermaid
flowchart LR
  C[("Git提交")] -->|"路径、类型、大小"| E["html-cli.js repo"] --> F["repo.html"] --> B[浏览器打开]
  W["未提交的改动"] -.->|"仅--worktree"| E
```

```sh
node /绝对路径/pm-skill/src/html-cli.js repo --project /绝对路径/我的仓库
```

| 想要 | 选项 |
| --- | --- |
| 换位置 | `--out /路径/repo.html`（默认`<仓库>/.pm/repo.html`，目录须已存在） |
| 看其它版本 | `--ref 分支、标签或提交`（默认`HEAD`） |
| 去掉某个目录或文件 | `--exclude docs/private`，可重复；末尾不加`/`，不是通配符 |
| 加上未提交的改动 | `--worktree` |

不需要计划数据库。`--project`须是仓库顶层目录。

## 页面

```text
仓库名 · 提交 · 生成时间
文件数 · 总大小 · 已排除        顶层大小  test ███████  src ██
搜索路径 · 扩展名 · 全部展开/收起 · 清除
▾ src/             目录    20 个文件   314 KB
  ├ html-cli.js    .js     文件        9 KB
工作区改动（仅--worktree）
```

| 项 | 说明 |
| --- | --- |
| 大小 | 提交中文件的大小，不是磁盘占用或Git历史 |
| 筛选 | 只影响文件树，不改变上方统计 |
| 工作区改动 | 相对当前`HEAD`与暂存区，不一定是`--ref`选的提交 |
| 目录关系 | 只是文件位置，不表示模块依赖或任务归属 |

## 结果

| 输出字段 | 含义 |
| --- | --- |
| `out` `bytes` `commit` `files` | 文件、大小、完整提交号、条目数 |
| `excluded` | 提交中被排除的条目数；0表示`--exclude`没有匹配到提交中的文件 |
| `worktree` | 改动数；`null`：没有读取工作区 |
| `gitIgnored` | `false`：页面可能被提交到Git；`null`：不在Git仓库 |

| 错误 | 处理 |
| --- | --- |
| `NOT_GIT_REPOSITORY` | 目录不是Git仓库 |
| `NOT_FOUND` | `--ref`不存在，或仓库还没有提交 |
| `OUTPUT_EXISTS` | 目标不是仓库页面，换一个`--out` |
| `TOO_LARGE` | 超过20000个条目，用`--exclude`缩小 |
| `GIT_FAILED` | Git不可用或读取失败 |
| `INVALID_ARGUMENT` | 选项不对、不是顶层目录，或输出路径不安全 |

## 分享前

| 页面里有 | 页面里没有 |
| --- | --- |
| 仓库目录名、提交号、文件路径、类型、大小 | 文件内容、作者、提交说明、远端地址 |
| `--worktree`：未提交与未跟踪的文件名 | 被Git忽略的文件、`--exclude`的路径 |

文件名本身也可能敏感。页面不联网，筛选只是隐藏，不是权限控制。

契约：[T-031][h-031-html-repo-view]。测试：

```sh
node --test test/repo-view.test.js test/repo-view-acceptance.test.js test/repo-cli-acceptance.test.js
```

[h-031-html-repo-view]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/031-html-repo-view.md
