[← admin角色卡](../roles/admin.md)

# 项目可选规则

## 预设

| ID | 名称 | 事实键 | 标题 | 开启参数 |
| --- | --- | --- | --- | --- |
| P1 | `review-rounds` | `rules.reviewRounds` | 审查轮次 | 无 |
| P2 | `writing-language` | `rules.writingLanguage` | 文档语言 | `language`：1–40码点，无控制字符或换行 |
| P3 | `affected-tests` | `rules.affectedTests` | 只跑相关测试 | `command`：1–200码点，无控制字符或换行 |
| P4 | `release-reuse` | `rules.releaseReuse` | 发布复用CI | `workflow`：匹配`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$` |
| P5 | `branch-parallel` | `rules.branchParallel` | 按分支并行开发 | 无 |
| P6 | `cross-platform-check` | `rules.crossPlatformCheck` | 合并前跨平台验证 | `platforms`：逗号分隔；取值`linux`/`windows`/`macos`/`android`，1–4个，不重复 |

| 规则正文 |
| --- |
| P1 审查轮次 |
| ├─&nbsp;每个任务推送前由新的独立上下文审查；一轮没有已证实的bug即停，最多3轮 |
| ├─&nbsp;第1轮看本任务改动与直接调用它的代码；第2、3轮只看上一轮的修复 |
| ├─&nbsp;已证实=有复现或违反契约；先写失败测试再修复；只剩低级bug时修复后不再审查 |
| └─&nbsp;第3轮仍有中/高级bug：修复后只复审该修复1次，不通过交用户决定 |
| P2 文档语言 |
| ├─&nbsp;文档、代码注释、任务合同、子智能体提示、PR与发布说明、提交信息（含标题）用`{language}` |
| └─&nbsp;保留feat/fix/docs等提交前缀；用户原话、代码标识符、命令、外部接口字段除外；旧文本不批量改写 |
| P3 只跑相关测试 |
| ├─&nbsp;每个任务只在本机当前平台与当前环境跑与改动相关的测试：`{command}` |
| └─&nbsp;全量测试与多平台兼容只在正式版发布前进行并修正 |
| P4 发布复用CI |
| ├─&nbsp;正式版发布前对默认分支上的发布提交跑一次CI工作流`{workflow}`；失败按平台修正后再打标签 |
| └─&nbsp;发布工作流复用同一提交已全绿的CI结果，不重复测试；没有可复用结果时自行测试 |
| P5 按分支并行开发 |
| ├─&nbsp;并行且改动大或文件可能重叠的写任务：派工前列出建议的任务（组）与分支名，用户确认后才用git.task-branch-create建立 |
| ├─&nbsp;每个分支一个仓库外的独立worktree，在其中派工、开发与局部测试；不在主工作区切换分支 |
| ├─&nbsp;完成后用git.task-branch-status汇总；用户勾选后用git.task-branch-merge按依赖顺序逐个--no-ff合入 |
| ├─&nbsp;合并冲突先自行在主工作区解决并重测，解决不了再问用户；合并与删除都不推送，推送另取同意 |
| ├─&nbsp;合并后用test.affected-run --cache --base <合并前提交>，闭包未变的测试复用分支上的通过结果 |
| └─&nbsp;经用户同意后用git.task-branch-remove删除已合并的分支与worktree |
| P6 合并前跨平台验证 |
| ├─&nbsp;项目声明支持的平台：{platforms}；派工前用platform.risk按明确基线列出改动→风险→平台→用例→理由 |
| ├─&nbsp;本机已有的平台本机测；缺的桌面平台自动用platform.check-request在任务分支只跑受影响用例（开启本规则即同意，不逐次询问） |
| ├─&nbsp;有.github/pm-platform-targets.json时，缺的系统+架构目标同样自动用platform.target-request触发并后台取结果；Wine、QEMU等模拟只在CI跑，不在项目目录生成 |
| ├─&nbsp;没有runner（如Android）、推送或触发失败、用例被跳过或未执行，都报“未验证”，不算通过；不推默认分支、不强推 |
| ├─&nbsp;失败先归因（产品/测试/环境）再修；不用整文件跳过、扩大flaky名单或无条件重试代替修复 |
| └─&nbsp;原失败平台复测通过并在另一平台回归后，才用platform.failure-close关闭；发布前的完整验证不变 |

## 开启流程

```text
存用户原话 → rules.project-list → 用户逐条确认 → rules.project-set
```

| 步骤 | 要求 |
| --- | --- |
| 1 | 先把用户原话存为`kind:"user"`输入 |
| 2 | 运行`project-rules-cli.js list --project ROOT`读取当前状态 |
| 3 | 向用户逐条展示规则、参数与将写入的事实 |
| 4 | 每条取得明确同意后，分别运行`enable` |
| 同意边界 | 默认值、加载技能、已登记MCP都不是同意 |

关闭规则也须逐条明确同意，并运行`disable`。写入须传刚读取的`expected-revision`。

## 事实值与生效条件

| 状态 | JSON字符串 |
| --- | --- |
| 开启且无参数 | `{"version":1,"enabled":true}` |
| 开启且有参数 | `{"version":1,"enabled":true,"language":"中文"}`等 |
| 关闭 | `{"version":1,"enabled":false}` |

| 条件 | 结果 |
| --- | --- |
| 事实不存在 | `off` |
| 合法关闭值 | `off` |
| `certainty`不是`confirmed` | `invalid`：`not-confirmed` |
| JSON、键、版本、类型或参数不合法 | `invalid`：`invalid-value` |
| 事实存在、已确认、JSON合法且`enabled:true` | `on` |

开启值的键必须恰为`version`、`enabled`及该预设参数。关闭值只能有`version`与`enabled`。

## 注入

| 渠道 | 时机与行为 |
| --- | --- |
| Claude Code | 四类`SessionStart`注入M1–M25，再注入已开启规则；恢复提示保持在最后 |
| pi | 每次`before_agent_start`注入；结构化`sections`分为强制约定与项目规则两段 |
| Antigravity | `SessionStart`及每次压缩后的首次`PreInvocation`重新注入 |
| 读取失败 | 在M1–M25后提示`pm-skill项目规则未读取（原因）；请用rules.project-list核实` |

存在[已确认安全约束](constraints.md#常设安全约束)时，项目规则段另附固定查询提醒，不注入约束正文，不启动专项，不改变P1–P6或受管区块。

无已开启规则且无已确认安全约束时，三宿主注入文本与仅含M1–M25时逐字一致。

## 项目受管区块

```text
rules.project-block预览 → 用户明确同意 → 加--write写入
```

| 项 | 规则 |
| --- | --- |
| 默认文件 | `<ROOT>/AGENTS.md`；也可选`CLAUDE.md` |
| 位置 | 新区块位于强制约定区块之后；没有强制约定区块时追加到文件末尾 |
| 开启规则 | 写入或更新`pm-skill:project-rules v1`受管区块 |
| 全部关闭 | 预览为`stale`；经同意写入后删除项目规则区块 |
| 安全 | 项目目录与目标文件不得是符号链接；标记冲突时不写 |

```sh
node src/rules-cli.js project-block --project ROOT [--file AGENTS.md|CLAUDE.md]
node src/rules-cli.js project-block --project ROOT [--file AGENTS.md|CLAUDE.md] --write
```

开启或关闭规则后，应先预览并提醒用户更新受管区块；写入仍须用户明确同意。

## P3命令

任意语言项目均可登记自己的测试命令。命令只作为已确认事实保存，不由核心模块解释。

Node内置测试器项目可登记技能自带的通用选择器：

```sh
node <技能目录>/src/affected-tests-cli.js --run
```

| 项 | 通用选择器行为 |
| --- | --- |
| 发现 | `*.test.{cjs,mjs,js}`、`*-test.*`、`*_test.*`、`test-*.*`、`test.*`、`test/**/*.{cjs,mjs,js}` |
| 相关性 | git改动、import链与路径字面量引用 |
| 回退 | 非测试改动未映射到测试时，运行全部候选测试 |
| 排除 | `node_modules/`不作为测试候选，也不进入依赖图 |

### 测试结果缓存

| 项 | 规则 |
| --- | --- |
| 键 | 测试文件及依赖闭包的内容哈希、Node版本、平台与架构 |
| 写入 | 只缓存逐文件通过的结果；失败与未知结果不缓存 |
| 位置 | 本机状态目录的`test-cache/`，不在项目仓库内，不提交 |
| 使用 | 分支合并后运行`--run --cache --base <合并前提交>` |
| 清理 | 运行`--clear-cache [--project ROOT]`清空本项目缓存 |
| 限制 | 依赖环境变量、网络或仓库外文件的测试可能误复用 |
| 回避 | 此类测试不加`--cache`，或先运行`--clear-cache` |

其它语言登记项目自己的命令，例如`pytest --testmon`或`go test ./...`；技能不代为安装工具。

## P4工作流模板

`workflow`只登记工作流文件名；开启P4本身不创建或修改`.github/`文件。

| 项 | 规则 |
| --- | --- |
| 前提 | 项目使用GitHub Actions，并已有要核对的CI工作流 |
| 预览 | 先运行`release-reuse-cli.js template`；不加`--write`时不写文件 |
| 写入 | 用户查看预览并明确同意后加`--write`；已有不同文件时整体拒绝 |
| 生成 | 写入独立核对脚本与可复用工作流；不修改项目已有发布工作流 |
| 接入 | CLI返回`snippet`；由用户自行加入现有发布工作流 |
| 回退 | 没有同一提交的全绿结果或核对失败时，发布流程继续自行测试 |

```sh
node <技能目录>/src/release-reuse-cli.js template \
  --project ROOT \
  --workflow FILE \
  [--job NAME]... \
  [--event workflow_dispatch|push]
```

确认预览中的路径、状态与摘要后，取得用户明确同意，再以相同参数加`--write`。

## P5按分支并行

详见[任务分支与worktree](git/task-branches.md)。项目开启P5后，每次会话都会注入以下流程。

```mermaid
flowchart LR
  S[建议任务组与分支名] --> U[用户确认]
  U --> C[git.task-branch-create]
  C --> W[worktree内派工与局部测试]
  W --> Q[git.task-branch-status]
  Q --> K[用户勾选并排序]
  K --> M[git.task-branch-merge]
  M --> F[冲突处理并重测]
  F --> T[test.affected-run --run --cache --base]
  T --> R[用户同意后git.task-branch-remove]
```

| 阶段 | 要求 |
| --- | --- |
| 建议与确认 | 并行且改动大或文件可能重叠时，先列出任务（组）与分支名；用户确认后才建立 |
| 建立 | 用`git.task-branch-create`建立仓库外独立worktree；不在主工作区切换分支 |
| 开发 | 在各worktree内派工、开发并运行局部测试 |
| 汇总 | 用`git.task-branch-status`汇总；用户勾选并确定依赖顺序 |
| 合并 | 用`git.task-branch-merge`依序执行`--no-ff`合并；不推送 |
| 冲突 | 在主工作区自行解决并重测；无法解决时再询问用户 |
| 合并后测试 | 运行`test.affected-run --run --cache --base <合并前提交>`复用闭包未变的通过结果 |
| 清理 | 用户明确同意后，用`git.task-branch-remove`删除已合并分支与worktree |

## P6合并前跨平台验证

| 能力 | 文档 |
| --- | --- |
| 改动风险与定向用例 | [平台风险分类与定向选测](platform-risk.md) |
| 任务分支Actions核验、结果与失败关闭 | [平台定向核验](platform-check.md) |

开启P6后，`platforms`只允许`linux`、`windows`、`macos`、`android`，须为1–4个不重复值。
缺少的桌面平台按常设同意自动核验；Android没有runner时报告“未验证”。
