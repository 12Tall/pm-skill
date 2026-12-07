# T-035：nightly打包与预发布

| 来源 | 内容 |
| --- | --- |
| `IMPR-D3` | 功能改进推main后出nightly；纯文档不出；附前后对比、清单、校验文件 |
| `U-GANTT-NIGHTLY-WEIGHTS` | 用户授权本仓库使用GitHub Actions并创建release |

```mermaid
flowchart LR
  S["每天定时 / 手动"] --> T["测试（只读权限）"] --> P{"plan：有功能改动?"}
  P -->|否| E["结束，不发布"]
  P -->|是| K["pack + verify"] --> D["草稿release + 上传"] --> C{"下载回读一致?"}
  C -->|是| R["转为预发布"]
  C -->|否| F["保留草稿，任务失败"]
```

仅本仓库使用；不是通用技能能力。不发布到其它渠道，不签名，不删除或覆盖任何已有release、tag、资产。

## 脚本：`scripts/nightly.js`

不联网，不调用`gh`，不写仓库；调用Git同`src/repo-snapshot.js`。成功为stdout单行JSON；失败为stderr单行`{"error":{"code","message"}}`、stdout空、退出1；支持`--help`。

| 命令 | 作用 |
| --- | --- |
| `plan --repo DIR --ref REF [--previous REF]` | 判断是否发布 |
| `pack --repo DIR --ref REF --out DIR [--previous REF]` | 写出全部资产；`--out`须不存在，父目录存在 |
| `verify --dir DIR [--commit SHA]` | 只读核对资产齐全、无多余、哈希与包内容一致 |

| 输出 | 字段 |
| --- | --- |
| `plan` | `{release,reason,commit,previous,tag,functional}`；`functional`为排序的改动路径 |
| `pack` | `{dir,commit,previous,tag,assets:[{name,bytes,sha256}]}` |
| `verify` | `{dir,commit,ok:true,assets}`；不一致→`INVALID_PACKAGE` |

| `plan`规则 | `release` | `reason` |
| --- | --- | --- |
| 没有`--previous` | true | `first` |
| 与previous相同的提交 | false | `same_commit` |
| previous不是该提交的祖先 | false | `not_descendant` |
| 两者之间功能路径有净改动 | true | `functional` |
| 其它 | false | `documentation_only` |

功能路径：`SKILL.md` `package.json` `src/` `hosts/` `config/` `scripts/`，但不含`scripts/nightly.js`。按两提交的树比较，含删除与改名的新旧路径。

`tag` = `nightly-<提交时间的UTC yyyyMMdd>-<提交SHA前12位>`，由提交唯一决定。

## 资产

| 文件 | 内容 |
| --- | --- |
| `pm-skill-<tag>.tar.gz` | 顶层目录`pm-skill/`；白名单同`docs/getting-started.md`第1节：`README.md` `SKILL.md` `package.json` `src` `hosts` `config` `docs` `examples` `scripts` `test`，不存在的跳过 |
| `manifest.json` | `{"contract":"pm.nightly","version":1,"commit","previous","tag","files":[{"path","mode","bytes","sha256"}]}`，路径按UTF-8字节排序 |
| `NOTES.md` | 前后对比 |
| `SHA256SUMS` | 以上三个文件，`sha256sum -c`可用 |

| 项 | 规则 |
| --- | --- |
| 来源 | 只取提交的Git对象，字节与blob相同；符号链接、子模块→`INVALID_SOURCE`；缺`SKILL.md` `package.json` `src/project-cli.js`→`INVALID_SOURCE` |
| 排除 | `.pm/` `.pi/` `.github/` `AGENTS.md`、数据库、日志及白名单外的一切 |
| 可复现 | 同一提交与previous在同一Node版本上字节相同：tar条目排序，uid/gid为0，mtime为提交时间，gzip头不含时间与文件名；tar由脚本用Node内建模块写，支持长路径与UTF-8，可被GNU tar解开 |
| `NOTES.md` | 表格：提交、上一版、改动文件数；`改进点 → 改进前 → 改进后 → 证据/限制`，每个提交一行，由提交标题生成；“改进前”写上一版提交，首次写“无基准”；注明“由提交标题自动生成，效果未另行核验”“截图：不适用”；提交标题是不可信文本，须转义Markdown、HTML、`@`提及与`#`引用；最多100个提交，超出写明省略数；不含作者与邮箱 |

## 工作流：`.github/workflows/nightly.yml`

| 项 | 规则 |
| --- | --- |
| 触发 | `schedule`每天UTC 17:23；`workflow_dispatch`，布尔输入`dry_run`默认true |
| 分支 | 仅`refs/heads/main`；整次运行使用同一个提交SHA |
| 权限 | 顶层`permissions: {}`；测试与打包`contents: read`；发布job单独`contents: write`；无其它权限与secret，只用`GITHUB_TOKEN` |
| 并发 | `concurrency`固定组，不取消进行中的运行 |
| action | 仅`actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1`（v7.0.1）与`actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`（v7.2.0）；`persist-credentials: false`；不缓存；上传下载job间文件不用其它action，发布job自行重新打包并核对与测试job相同的`SHA256SUMS`哈希 |
| 运行器 | `ubuntu-24.04`，每个job有`timeout-minutes`（≤15）；Node 22.13.0 |
| 测试 | `npm test`、`npm run test:entrypoints`、`test/evolved/*.test.js`、HTML、仓库视图、备份恢复测试；失败即停止 |
| 上一版 | 已发布（非草稿）、tag形如上述格式、且tag指向的提交SHA前12位相符的最近一个release；查询失败→任务失败，不当作“没有” |
| 已存在 | 同tag的release（含草稿）或Git tag已存在：已发布→正常结束；草稿或只有tag→任务失败并提示人工处理 |
| 发布 | `gh release create --draft --prerelease --target <SHA>`带全部资产 → 下载到新目录 → `verify`与逐字节比较 → `--draft=false`，保持prerelease、不设为latest → 回读release状态、tag指向的SHA、资产名与大小 |
| 失败 | 不重试，不删除；草稿保留 |
| dry_run | 执行测试、plan、pack、verify，不运行发布job；定时触发视为`dry_run=false` |
| 注入 | 表达式只经`env`传入shell，不直接拼进`run`；shell用`bash`且`set -euo pipefail` |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `scripts/nightly.js` `.github/workflows/nightly.yml` `test/nightly.test.js` |
| 独立测试 | `test/nightly-acceptance.test.js` |

`src/`不改，可import `src/repo-snapshot.js`的导出。测试只用临时合成Git仓库；工作流中的发布步骤用本地假`gh`执行。子智能体不访问GitHub；推送、dry-run与首次真实发布由主控执行。`npm test`固定清单不变。

## 复核后的调整

| 项 | 规则 |
| --- | --- |
| 回读release状态 | `gh release view --json`没有`isLatest`（gh 2.106.0实测；可用字段：assets isDraft isPrerelease tagName targetCommitish等）；改用`gh api repos/OWNER/REPO/releases/tags/TAG`读draft、prerelease、资产名与大小，`gh api repos/OWNER/REPO/releases/latest`确认latest不是本tag，其404表示没有latest，其它失败→任务失败 |
| 令牌 | 运行仓库测试的步骤不含`GH_TOKEN`；plan与查询为其后的独立步骤 |
| 测试 | 另加`test/install*.test.js`与`test/er-*.test.js`；某组文件不存在→失败，不静默跳过 |
| 假`gh` | 测试用的假`gh`对未知子命令、未知选项和未知JSON字段报错 |
| 调用写法 | 命令参数可放在bash数组里；测试不要求字面出现`scripts/nightly.js plan` |
