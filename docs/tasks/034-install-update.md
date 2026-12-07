# T-034：技能目录的安装、更新与回滚

| 来源 | 内容 |
| --- | --- |
| `IMPR-D2` | 安装到新目标的验证、升级、回滚；本地安装不是发布 |
| `U-INSTALL-START` | 用户要求继续未完成的任务；选本项是主控建议 |

```mermaid
flowchart LR
  G[("本地克隆中的提交")] -->|install| D["DIR（含安装清单）"]
  G -->|update| N[新版本] -->|换入| D
  D -->|换出，保留| P["DIR.previous"]
  P -->|rollback：互换| D
```

不联网、不fetch、不上传；不改宿主配置；不读写任何项目的`.pm/`；不打包发布、不签名；不选择提交，由用户给出。

## 命令：`scripts/install.js`

| 命令 | 作用 |
| --- | --- |
| `install --ref REF --to DIR [--from REPO]` | 装到新目录 |
| `update --ref REF --to DIR [--from REPO]` | 换成另一个提交（新旧均可），保留当前版本 |
| `rollback --to DIR` | 与`DIR.previous`互换；再运行一次即换回 |
| `verify --to DIR` | 核对文件与安装清单，只读 |

| 项 | 规则 |
| --- | --- |
| `--from` | Git工作区顶层目录，默认脚本所在的仓库；不是Git仓库→`NOT_GIT_REPOSITORY` |
| `--ref` | 必填，无默认；先解析为完整提交SHA；不存在→`NOT_FOUND`；以`-`开头→`INVALID_ARGUMENT` |
| `--to` | 必填；父目录须存在；不得是符号链接，不得在`--from`之内或包含它 |
| 输出 | 成功为stdout单行JSON；失败为stderr单行`{"error":{"code","message"}}`、stdout空、退出1；支持`--help` |
| `install` | `{dir,commit,files}` |
| `update` | `{dir,commit,files,previous:{dir,commit}}`；提交与当前相同且文件完好→`{dir,commit,files,previous:null}`，不改动 |
| `rollback` | `{dir,commit,previous:{dir,commit}}` |
| `verify` | `{dir,commit,files,ok,modified,missing,extra}`；后三项为排序的相对路径；有差异时仍输出，`ok:false`，退出2 |

## 内容

| 项 | 规则 |
| --- | --- |
| 白名单 | 提交中的`README.md` `SKILL.md` `package.json` `src` `hosts` `config` `docs` `examples` `scripts` `test`；其余不装（含`.pm` `.pi` `AGENTS.md`）；某个旧提交没有其中的目录时跳过 |
| 必须有 | `SKILL.md` `package.json` `src/project-cli.js`，否则`INVALID_SOURCE` |
| 来源 | 只取提交里的Git对象，与工作区和暂存区无关；字节与blob相同，不做行尾转换、`export-subst`、filter |
| 类型 | 只接受普通文件与可执行文件；符号链接、子模块→`INVALID_SOURCE` |
| 权限 | 目录0755，文件0644或0755 |
| 调用Git | 同`src/repo-snapshot.js`：参数数组、无shell、时限、清理后的环境；不写仓库 |

安装清单`DIR/.pm-skill-install.json`：`{"contract":"pm.skill-install","version":1,"commit","files":[{"path","mode","bytes","sha256"}]}`，按路径的UTF-8字节排序，不含自身、时间或来源路径。清单用于发现改动，不是签名。

## 安装、更新、回滚

```text
install   DIR须不存在（空目录也算存在）→ 同级临时目录写好并校验 → 改名为DIR
update    verify(DIR)通过 → 同级临时目录写好并校验
          → 旧的DIR.previous（若有，须有合法清单且完好）移到临时名
          → DIR改名为DIR.previous → 新目录改名为DIR → 删除更早的那份
rollback  verify(DIR)与verify(DIR.previous)都通过 → 经临时名互换
```

| 情况 | 结果 |
| --- | --- |
| `install`目标存在 | `TARGET_EXISTS`，不改动 |
| 没有合法清单 | `NOT_INSTALLED`，不改动；绝不接管或删除不是本工具装的目录 |
| DIR或DIR.previous有改动、缺失、多余文件 | `MODIFIED`，不改动；没有强制选项 |
| 没有`DIR.previous`时`rollback` | `NO_PREVIOUS` |
| 中途失败 | 已改名的移回原处，报告原错误；移不回时错误信息写明每份目录的位置 |
| 删除范围 | 只删本次的临时目录，以及`update`中校验完好的更早那份；不跟随符号链接 |
| 进程被强杀 | 任何时刻DIR或DIR.previous至少有一份完整版本；残留的临时目录不被当作安装，也不被自动删除 |
| 同时运行 | 以同级锁目录互斥，第二个→`BUSY`；被强杀留下的锁不自动清除，错误信息写明锁的路径 |
| 项目数据 | 更新与回滚不改变任何项目数据库；数据库结构不随之降级 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `scripts/install.js` `test/install.test.js` |
| 独立测试 | `test/install-acceptance.test.js` |

`src/`不改，可import `src/repo-snapshot.js`的导出。测试只用临时合成Git仓库与目录，不依赖全局Git配置。用真实提交演练与文档由主控执行。`npm test`固定清单不变。
