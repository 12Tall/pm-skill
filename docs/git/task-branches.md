# 任务分支与worktree

[← git角色卡](../../roles/git.md)

项目开启P5后，此流程会在每次会话注入；见[项目可选规则](../project-rules.md#p5按分支并行)。

## 流程

```mermaid
flowchart LR
  S[智能体建议任务分组] --> U[用户确认]
  U --> C[create]
  C --> D[各worktree派工]
  D --> T[局部测试]
  T --> Q[status]
  Q --> K[用户勾选与排序]
  K --> M[merge]
  M --> G{是否冲突?}
  G -->|否| R[remove]
  G -->|是| A[主worktree重新git merge --no-ff]
  A --> F[智能体解决冲突并重测]
  F --> H{能否解决?}
  H -->|是| R
  H -->|否| X[询问用户]
```

## 适用边界

| 项 | 规则 |
| --- | --- |
| 建议 | 是否值得开任务分支由智能体判断，工具不替代语义判断 |
| 适用 | 并行且改动大的任务；一个任务或一组紧密任务使用一个分支 |
| 主目录 | `--project`必须是主worktree顶层，不能传子目录或链接worktree |
| 写入 | `create`、`merge`、`remove`每次都须用户明确同意 |
| 状态 | `status`只读，可直接核对领先、落后、合并和未提交改动 |
| 远端 | 四个命令都不推送，也不删除远端分支 |
| 推送 | 如需推送，另按角色卡核实目标并取得push同意 |

## 派工

在独立worktree中执行任务，避免多个写手共享同一工作目录：

```sh
node <技能目录>/src/headless-cli.js run \
  --node TASK_ID --project ROOT --cwd <worktree> --mode write --out RESULT.json
```

派工仍须遵守`dispatch`角色、运行配置、读写范围和独立测试上下文。

## 命令

| 操作 | 命令 | 结果 |
| --- | --- | --- |
| 建立 | `node src/task-branch-cli.js create --project ROOT --branch NAME --base REF [--path DIR]` | 新分支、独立worktree、基准SHA |
| 状态 | `node src/task-branch-cli.js status --project ROOT [--into BRANCH]` | 各任务分支的ahead、behind、merged、dirty |
| 合并 | `node src/task-branch-cli.js merge --project ROOT --branch B [--branch B ...] [--into BRANCH]` | 按参数顺序执行`--no-ff`合并 |
| 清理 | `node src/task-branch-cli.js remove --project ROOT --branch B [--branch B ...] [--into BRANCH]` | 删除已合并分支及其干净worktree |
| 帮助 | `node src/task-branch-cli.js --help` | JSON格式命令说明 |

## 默认worktree位置

省略`--path`时，目录位于主仓库之外：

```text
<ROOT父目录>/<ROOT目录名>.worktrees/<分支名>
```

分支名中的`/`会转成`-`。例如`task/api`对应`repo.worktrees/task-api`。

## 合并与冲突

| 阶段 | 行为 |
| --- | --- |
| 合并前 | 一次检查主worktree、全部分支和全部关联worktree |
| 合并 | 用户勾选并排序后，逐个执行`git merge --no-ff --no-edit` |
| 已合并 | 返回`already-merged`，不新增提交 |
| 冲突 | 中止当前合并，报告冲突文件，后续分支标为`not-attempted` |
| 回滚 | 主worktree回到该次合并前的HEAD，并保持干净 |
| 解决 | 智能体在主worktree重新执行`git merge --no-ff <分支>`并处理冲突 |
| 重测 | 解决后运行受影响测试；无法可靠解决时询问用户 |

## 清理门禁

`remove`先检查整批分支。任一分支未合入目标、仍被主worktree使用，
或关联worktree不干净时，整批都不删除。

清理只使用非强制命令：

```sh
git worktree remove <path>
git branch -d -- <branch>
```
