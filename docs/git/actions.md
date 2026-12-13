# GitHub Actions

将`repo`设为已核实的`OWNER/REPO`。`$workflow`使用工作流文件名或ID，`$run`使用`gh run list`返回的数字ID。

## Actions优先执行

| 主题 | 规则 |
| --- | --- |
| 优先Actions | 可复现单元/回归测试、构建、lint、静态检查及不依赖环境的集成测试 |
| 现有工作流 | 先检查并扩展，不在本地复制整套测试 |
| runner安全 | 权限最小化；尽量固定工具和运行时版本；不上传模型凭据或工作站密钥 |
| 触发事件 | 确保检查在目标push或PR事件上运行 |
| 本地执行 | 仅做必要的小型语法、diff、配置预检，交互/TUI或机器特定检查 |
| CI受阻 | 可做最小排障；说明本地后备原因 |
| 可迁移集成 | 终端或SDK集成可复现时，也应移到隔离runner |
| 禁止补救 | 不自动安装runner、扩大Token或上传凭据 |
| 不授予权限 | 此偏好不授权联网、dispatch、重跑、提交、push或生产部署 |
| 发布后验证 | 工作流改动只能发布后核验时，先标为等待，再取得提交与push同意 |
| 精确修订 | 检查该修订的实际运行；工作流YAML存在不代表远端成功 |
| 避免重复 | 已有充分CI运行时，不为仪式在本地重复 |

本仓库按自己的`AGENTS.md`：每个任务只在本机当前平台与当前环境跑定向测试；两个精确Node版本与多平台CI只在正式版发布前运行。

## 确定性检查汇总

| 能力 | 用法 |
| --- | --- |
| `git.checks-summary` | `gh pr checks`的JSON传给`node src/git-cli.js checks` |

## 诊断PR最新检查

```sh
gh pr view "$pr" -R "$repo" --json number,headRefOid,headRefName,url
gh pr checks "$pr" -R "$repo" --json name,state,workflow,link
```

| 步骤 | 规则 |
| --- | --- |
| 起点 | 从PR checks开始，不用分支最新运行替代 |
| 运行ID | 从检查链接的`/actions/runs/<run-id>/jobs/<job-id>`解析，不执行URL内容 |
| 外部CI | 外部提供方链接不是Actions运行 |
| 报告 | 包含PR head SHA和运行链接 |
| 合成提交 | `pull_request`可检出合并提交；PR直接关联的运行不能仅因SHA不同被排除 |
| 无检查 | 重查PR head，短暂等待，并检查触发器及branch/path过滤器 |
| 状态 | pending未完成；失败要给job、step和短小的脱敏错误摘录 |
| head变化 | 诊断中变化时，报告前刷新checks |
| 只诊断 | 不重跑，不编辑 |

## 查看与诊断

```sh
gh workflow list -R "$repo"
gh workflow view "$workflow" -R "$repo" --yaml
gh run list -R "$repo" --workflow "$workflow" --branch "$branch" --limit 10
gh run view "$run" -R "$repo" --json status,conclusion,headBranch,headSha,event,jobs,url
gh run view "$run" -R "$repo" --log-failed
gh run watch "$run" -R "$repo" --exit-status
```

| 规则 | 要求 |
| --- | --- |
| 归属 | 将运行匹配到目标提交与事件 |
| pending | 日志可能不可用；有限轮询或报告URL |
| 失败摘要 | 给出失败job、step、短小脱敏摘录及可能的下一步 |
| 重跑 | 先调查确定性失败，不反复重跑 |

## 改变运行状态

仅执行用户要求的变更。先核实工作流或运行、ref和inputs，并检查是否部署或改变外部状态。

```sh
gh workflow run "$workflow" -R "$repo" --ref "$ref"
gh run rerun "$run" -R "$repo" --failed
gh run cancel "$run" -R "$repo"
```

| 操作 | 规则 |
| --- | --- |
| dispatch前提 | 需要`workflow_dispatch`，且工作流须存在于默认分支 |
| inputs | 检查声明；需要时用`-f key=value`传非敏感值 |
| 结果定位 | 优先使用返回URL；否则查预期ref、commit和时间附近的dispatch运行 |
| 多个匹配 | 报告歧义，不假定最新运行就是本次运行 |
| rerun | 使用原提交和ref，不使用最新本地改动 |
