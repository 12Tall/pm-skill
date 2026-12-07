# T-031：只读HTML仓库视图

| 来源 | 内容 |
| --- | --- |
| `U-HTML-CHARTS-REQUEST` | 项目组织框图做成HTML，便于筛选、理解和展示 |
| `U-HTML-REPO-START` | 任务视图交付后用户回复“continue”；选仓库视图为下一项是主控建议 |

```mermaid
flowchart LR
  C[("Git提交")] -->|"ls-tree：路径、类型、大小"| S["repo snapshot v1"] --> R["renderRepoHtml（纯函数）"] --> F["单个离线HTML"]
  W["工作区状态"] -.->|"仅--worktree"| S
```

不读文件内容、作者、提交说明、远端地址；不推断模块关系或任务与文件的对应。甘特、ER不在范围。

## 命令

`node src/html-cli.js repo --project ROOT [--out FILE] [--ref REF] [--exclude PATH]... [--worktree]`

| 项 | 规则 |
| --- | --- |
| `--project` | Git工作区顶层目录；非Git→`NOT_GIT_REPOSITORY`；子目录→`INVALID_ARGUMENT`；不需要计划数据库，不加载SQLite |
| `--ref` | 默认`HEAD`，先解析为完整提交SHA再读取；不存在或无提交→`NOT_FOUND`；以`-`开头→`INVALID_ARGUMENT` |
| `--exclude` | 可重复；仓库相对的文件或目录，按路径段匹配（`docs`不匹配`docs2`），不是通配符；绝对路径、空段、`.`、`..`→`INVALID_ARGUMENT`；同时作用于工作区列表 |
| `--worktree` | 另加工作区改动列表；默认完全不读取工作区状态，未跟踪文件名不进入页面 |
| `--out` | 默认`<ROOT>/.pm/repo.html`；父目录须存在，不自动创建 |
| 写入 | 与`export`相同的原子写入、0600、链接检查；标记`<!-- pm-skill:repo-html v1 -->`；两种页面不能互相覆盖→`OUTPUT_EXISTS` |
| 成功 | stdout单行`{"out","commit","files","excluded","worktree","bytes","gitIgnored"}`；`excluded`为提交中被排除的条目数；`worktree`为改动数或null |
| 失败 | 与`export`相同；超过20000条目→`TOO_LARGE`；Git不可用或失败→`GIT_FAILED`，不回显Git的stderr |
| `export` | 参数、输出、页面字节不变；`--help`同时列出两个命令 |

## 数据：`src/repo-snapshot.js` 导出 `readRepoSnapshot({projectDir, ref, exclude, worktree})`

```text
{ contract:"pm.repo-snapshot", version:1,
  name,                     项目目录名，不含绝对路径
  commit, excluded,         完整SHA；被排除条目数
  entries:[{path,kind,size}],   kind: file|executable|symlink|submodule；submodule的size为null
  changes:null | [{path,from,index,worktree}] }   porcelain两列状态；from仅重命名/复制，否则null
```

| 项 | 规则 |
| --- | --- |
| 调用Git | 参数数组、`shell:false`、有时限和输出上限、`-z`解析；清除继承的`GIT_*`后设`GIT_OPTIONAL_LOCKS=0`、`GIT_NO_LAZY_FETCH=1`；`core.fsmonitor=false`；不联网、不写仓库 |
| 顺序 | entries与changes按路径的UTF-8字节排序，确定 |
| 路径 | 中文、空格、换行、引号原样；非法UTF-8字节写为`\xNN` |
| 排除后的重命名 | 新旧任一路径被排除则整条不输出 |

## 页面：`src/repo-view.js` 导出 `renderRepoHtml(snapshot, {generatedAt})`

纯函数，相同输入相同字节；非法输入抛`INVALID_ARGUMENT`；不import SQLite、pi、子进程。

```text
┌ 仓库名 · 提交 82de73fe500f · 生成时间 · 只读快照 ───────────────┐
│ 113 个文件 · 1.2 MB · 已排除 0      顶层大小                     │
│                                     test ███████████ 620 KB     │
│                                     src  ██████ 340 KB          │
├ 搜索路径 · 扩展名 · 全部展开/收起 · 清除 ───────────────────────┤
│ 显示 12 / 113 个文件                                            │
│ ▾ src/                 18 个文件   340 KB                       │
│   ├ html-cli.js        .js         8.1 KB                       │
│ 工作区改动（仅--worktree）：与上面的提交分开                     │
└──────────────────────────────────────────────────────────────────┘
```

| 项 | 规则 |
| --- | --- |
| 树 | 原生`details`；目录在前、文件在后，各按字节序；默认只展开顶层目录所在的一层（顶层目录本身收起） |
| 大小 | 提交中blob字节数；1024进位，`title`有精确字节；子模块写“子模块”，不计大小 |
| 条形 | 顶层条目按大小取前8，其余合为“其他”；单一色相（浅`#257de0`深`#338ced`），每条有名称与数值；根目录文件合为“根目录文件” |
| 扩展名 | 最后一个`.`之后的小写；`.gitignore`类与无点文件为“无扩展名” |
| 筛选 | 搜索不分大小写匹配完整路径；与扩展名取交集；命中文件保留并展开祖先目录；数量只计文件；清除后恢复原展开状态；不改变上方统计 |
| 工作区 | 有`--worktree`才有此节；注明相对当前HEAD与暂存区，不一定是所选提交；状态用文字（新增、修改、删除、重命名、未跟踪、冲突等），分暂存与未暂存 |
| 空 | 空提交、无改动、无命中各有说明 |
| 其余 | 主题、无JavaScript可读、键盘、`aria-live`、360px无横向滚动、打印完整展开后恢复、固定筛选栏不透明、行内有空白字符：同T-030 |
| 安全 | T-030“安全”一节全部适用 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/repo-snapshot.js` `src/repo-view.js` `src/html-cli.js` `test/repo-view.test.js` |
| 独立测试 | `test/repo-view-acceptance.test.js` `test/repo-cli-acceptance.test.js` |

`src/html-view.js`不改。测试只用临时合成Git仓库，不依赖全局Git配置。浏览器检查与真实仓库导出由主控执行。`npm test`固定清单不变。

## 合并与浏览器检查后的调整

| 项 | 规则 |
| --- | --- |
| `gitIgnored`检查 | 两个命令都与仓库读取使用同一份清理过的Git环境（清除继承的`GIT_*`、`core.fsmonitor=false`） |
| 概览文字 | “文件总大小”，不写“Blob” |
| 未跟踪 | 只写“未跟踪”，不加“未暂存：” |
| 快照中的路径 | 与Git一致：无空段、`.`、`..`，不以`/`开头；否则`INVALID_ARGUMENT` |
