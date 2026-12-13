# nightly预发布

本仓库自用的GitHub Actions：有功能改动时，把main打包成预发布。其它项目不会用到。

```mermaid
flowchart LR
  S["每天17:23 UTC / 手动"] --> T[测试] --> P{"功能文件有改动?"}
  P -->|否| E[不发布]
  P -->|是| K[打包、核对] --> D[草稿并回读] --> R[预发布]
```

| 想要 | 命令 |
| --- | --- |
| 只测试和打包，不发布 | `gh workflow run nightly.yml -f dry_run=true` |
| 现在就发布 | `gh workflow run nightly.yml -f dry_run=false` |
| 看运行结果 | `gh run list --workflow nightly.yml` |
| 停用定时任务 | `gh workflow disable nightly.yml` |

| 项 | 规则 |
| --- | --- |
| 功能文件 | `SKILL.md` `package.json` `src/` `hosts/` `config/` `scripts/`（不含`scripts/nightly.js`）；只改文档不发布 |
| 标签 | `nightly-<提交日期>-<提交号前12位>`；同一提交只发布一次 |
| 资产 | `pm-skill-<标签>.tar.gz` `manifest.json` `NOTES.md` `plan.html` `gantt.html` `SHA256SUMS` |
| 网页 | `plan.html`与`gantt.html`取自发布提交中的`progress/`，原样上传，计入`SHA256SUMS` |
| NOTES.md | 列出上一版以来全部提交，按新功能/修复/文档/其它分组 |
| 正式版 | main上的`vX.Y.Z`标签触发核对；复用同提交全绿`standard`，否则测试，再打包与发布 |
| 不包含 | `.pm/`、数据库、日志、会话、`AGENTS.md` |
| 权限 | 测试步骤没有令牌；只有发布任务可写`contents` |
| 已有的release、标签 | 从不覆盖或删除 |

## 正式版（标签触发）

```mermaid
flowchart LR
  V[核对标签与main] --> R{同一提交已有全绿standard?}
  R -->|是| D[创建草稿]
  R -->|否| T[标准矩阵测试] --> D
  D --> C[下载校验] --> P[公开为latest]
```

| 步骤 | 操作 |
| --- | --- |
| 1 | 在main提交`package.json`版本更新，版本须等于标签去掉`v`后的值 |
| 2 | 可选新增`docs/releases/<tag>.md`；格式见[手写摘要](releases/README.md) |
| 2a | 合并Actions全绿且审查通过的`platform/`分支；未通过的留待下次；见[适配平台分支](git/platform-branches.md) |
| 3 | 推送待发布main；在该提交上运行`gh workflow run ci-matrix.yml -f tier=standard`并核对SHA。某平台失败按[发布验证失败][platform-fix]处理；整合回main后重验 |
| 3a | 全部通过后，在已验证的SHA上创建并推送`vX.Y.Z`标签 |
| 4 | Actions选择低于当前版本的最高正式标签；同一提交已有全绿`standard`运行则复用，否则运行标准矩阵；生成六个资产 |
| 5 | 工作流创建草稿，下载后核对校验和与提交；成功才公开并设为latest |
| 5a | 发布核实后，删除已合并进该发布标签的`platform/`分支，包括本地与远端；其它分支不动 |

| 失败位置 | 结果与处理 |
| --- | --- |
| 标签、main可达性、版本或上一正式版检查 | 不创建release；修正后使用新标签，或人工处理错误标签 |
| 测试或打包 | 不创建release；修复main后使用新标签 |
| 草稿创建后的上传或校验 | 保留草稿且任务失败；人工检查，工作流不会覆盖或删除 |
| 已有同名release或标签对象已变化 | 立即失败；人工核对，不自动覆盖或删除 |

正式版工作流只使用`GITHUB_TOKEN`。只有发布任务有`contents: write`，其它任务只读。

## 使用发布包

```sh
gh release download nightly-日期-提交 --dir 新目录 && cd 新目录
sha256sum -c SHA256SUMS && tar -xzf pm-skill-nightly-*.tar.gz
```

校验文件用于发现损坏，不是签名。需要更新和回滚时用[安装工具](install.md)，它从克隆安装，不读取发布包。

## 出错时

| 现象 | 处理 |
| --- | --- |
| 测试失败 | 不发布；修复后等下次运行 |
| 网页缺失或标记不符 | 不发布；本地运行`progress-cli.js write --html-dir progress`后提交，再发布 |
| 留下草稿release | 上传或回读没有完成；人工检查后删除草稿，再重新运行 |
| 有标签但没有release | 人工核对该标签，工作流不会覆盖它 |
| 发布后核对失败 | release已公开但任务标为失败；人工检查资产 |

契约：[T-035][h-035-nightly]。测试：

```sh
node --test test/nightly.test.js test/nightly-acceptance.test.js
```

[platform-fix]: git/platform-branches.md#发布验证失败

[h-035-nightly]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/035-nightly.md
