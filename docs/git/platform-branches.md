# 适配平台分支

[← git角色卡](../../roles/git.md)

## 流程图

```mermaid
flowchart LR
  B[开分支] --> P[推送]
  P --> A[Actions测试]
  A --> R[智能体修复与审查]
  R --> G{全部通过?}
  G -->|否| A
  G -->|是| M[发布前合并]
  M --> D[默认分支发布]
  D --> V[核实]
  V --> C[删除已合并平台分支]
```

## 开启

| 项 | 规则 |
| --- | --- |
| 用户原话 | 用户确认该项目启用本流程后，先保存原话 |
| 事实 | 用`fact.set`保存`git.platformBranchFlow`，`certainty: confirmed`，写明范围与发布后自动删除 |
| 未开启 | 不开平台分支、不自动删除；删除仍按角色卡先问 |
| 本仓库 | 已开启：`U-PLATFORM-BRANCH-ANSWERS-20261213` |

## 规则

| 阶段 | 规则 |
| --- | --- |
| 适用 | 被管理项目与本仓库；“适配平台”指新操作系统、宿主或运行环境；一个平台一个分支 |
| 开分支 | 从默认分支开`platform/<平台名>`；平台名小写，用`-`分隔 |
| 测试 | 推送后用该项目的Actions跑测试；本仓库手动触发`ci-matrix.yml`；命令见下表 |
| 被管理项目测试 | 没有合适工作流时，先问是否新增 |
| 修复与审查 | 智能体读取Actions结果与失败日志；在该分支先写失败测试，再修复 |
| 审查上下文 | 按项目审查规则在新上下文审查；仓库不存模型密钥 |
| 合并时机 | 默认分支准备发布时，只合并Actions全绿且审查通过的平台分支；按[默认合并规则](merging.md) |
| 统一发布 | 合并后在默认分支上跑发布前测试，通过才发布 |
| 删除 | 发布核实成功后，自动删除已合并进发布提交的平台分支，包括本地与远端 |
| 删除授权 | 该项目已确认的`git.platformBranchFlow`事实即为上述删除的常设同意 |
| squash或rebase合并 | 分支提交不在标签祖先中，核实不通过；不自动删除，先问 |
| 不删 | 未合并、未验证或非`platform/`分支一律不动；保留到下次发布 |
| 同意边界 | 自动删除仅限“删除”行所述分支；其它删除、强推仍须先问 |

## 发布验证失败

| 项 | 规则 |
| --- | --- |
| 适用 | 正式版发布前验证中某个平台失败 |
| 分支 | 从待发布main开`platform/<平台>`，如`platform/linux`、`platform/windows` |
| 测试 | 只跑该平台tier，并加本机可测的定向测试 |
| 单平台CI | `gh workflow run ci-matrix.yml -R OWNER/REPO --ref platform/<平台> -f tier=ubuntu\|windows\|macos` |
| 修正 | 先写失败测试再修复，并按审查规则审查 |
| 整合 | 各分支通过后合并回main |
| 再验证 | main上运行`node scripts/test-full.js`两版本和`tier=standard`；通过后打标签 |
| 删除 | 沿用本文件的删除规则 |

## 命令

| 步骤 | 命令 |
| --- | --- |
| 开分支 | `git switch -c platform/<名> origin/<默认分支>` |
| 推送 | `git push -u origin platform/<名>`；push同意规则不变 |
| 触发测试（本仓库） | `gh workflow run ci-matrix.yml -R OWNER/REPO --ref platform/<名> -f tier=full` |
| 看结果 | 见[GitHub Actions](actions.md) |
| 核实已合并 | `git fetch origin --prune`；再执行下行命令，退出码为0才算已合并 |
| 核实命令 | `git merge-base --is-ancestor origin/platform/<名> <发布标签>` |
| 删除远端 | `git push origin --delete platform/<名>` |
| 核实本地 | `git merge-base --is-ancestor platform/<名> <发布标签>`；退出码为0才删本地分支 |
| 删除本地 | 本地核实通过后`git branch -d platform/<名>`；不用`-D` |
