# 本仓库的自进化

> 仅用于开发pm-skill自身。对其它项目运行返回`NOT_THIS_REPO`。通用派工见[无头子智能体](headless.md)。

```mermaid
flowchart TD
  A["预检：本仓库、main=origin/main、配置已确认"] --> B[基线测试]
  B --> C["规划 gpt-6-astra（只读）"]
  C -->|需要用户决定| Q[needs_user：写入待答问题]
  C --> D["实现 gpt-5.6-sol"]
  D --> S1{只改了计划内文件?} -->|否| X[rejected]
  S1 -->|是| T["测试 gpt-5.6-sol（新上下文）"]
  T --> G{"门禁：断网沙箱内全部测试"}
  G -->|通过| R{"验收 gpt-6-astra"}
  G -->|失败| W["返工，最多1次"]
  R -->|不接受| W
  W --> G
  W -->|第2次仍失败| X
  R -->|接受| P{--push?}
  P -->|否| Y["ready：留在本地分支"]
  P -->|是| Z["delivered：推送main并回写计划库"]
```

模型取自已确认的[运行配置](runtime-onboarding.md)；图中是`team`候选的当前值。

| 已确认配置 | 自进化可用条件 |
| --- | --- |
| v1 / v2 | `host: pi`且`dispatchMode: external-cli`，行为不变 |
| v3 | `evolution`不为`null`；不检查`hosts` |

v3的`evolution`仍只驱动本仓库自进化，循环仍只通过pi启动工作者；它不表示任意agent命令参与，也不安装或启用压缩适配。当前三宿主压缩方式见[压缩次数上限](compaction-limit.md)。

## 命令

```sh
SKILL_HOME=/绝对路径/干净的技能目录
PROJECT=/绝对路径/pm-skill
E=$SKILL_HOME/src/evolve-cli.js
```

| 目的 | 命令 |
| --- | --- |
| 列出可选项（不调用模型） | `node $E eligible --project $PROJECT --root IMPR-ROOT` |
| 跑一项并推送 | `node $E cycle --project $PROJECT --root IMPR-ROOT --push` |
| 指定一项 | `node $E cycle --project $PROJECT --node ID --push` |
| 只到本地分支 | 去掉`--push` |
| 下一轮用上新版本 | `git -C $SKILL_HOME pull --ff-only` |

可选项 = 叶子 ∧ `planned` ∧ 无待答问题 ∧ 祖先未完成/阻塞/取消。

## 结果

| `status` | 退出码 | main | 计划库 | 工作成果 |
| --- | --- | --- | --- | --- |
| `delivered` | 0 | 已推送 | 整项完成→`done`，否则只记录 | main |
| `ready` | 0 | 不变 | 记录 | 分支`evolve/<runId>` |
| `needs_user` | 0 | 不变 | 新增问题 | — |
| `no_work` | 0 | 不变 | 不变 | — |
| `rejected` | 2 | 不变 | 节点→`blocked` | 分支 |
| `worker_failed` `baseline_failed` `stale_remote` | 2 | 不变 | 记录 | 分支 |
| `push_failed` | 2 | 用`git ls-remote`核对 | 记录 | 分支 |

日志：`.pm/evolve/<runId>/`（不入Git）。

## 循环不能改的内容

| 路径 | 原因 |
| --- | --- |
| `src/headless*.js` `src/evolve*.js` | 自己的门禁 |
| `test/`（`test/evolved/`新文件除外） | 已有测试 |
| `package.json` `AGENTS.md` `CLAUDE.md` `.github/` `.git*` | 影响执行与指令 |
| `.pm/` `.pi/` `.env*` `dist/` | 本地数据与产物 |
| 主检出里未提交的文件 | 用户正在进行的工作 |

## 故障处理

| 现象 | 处理 |
| --- | --- |
| `CYCLE_RUNNING`但没有循环在运行 | 删除空目录`.pm/evolve/lock`，再`git worktree prune` |
| `MAIN_NOT_SYNCED` | 使本地main与origin/main一致 |
| pi登录失效 | 在宿主重新登录（沙箱内刷新的凭据不会写回） |

`--push`的把关只有测试和模型验收，两者都可能漏掉错误。验收提示总是列出全部改动文件，差异按整文件最多48 KiB，其余文件要求审查者在工作树中读取。

## 测试

沙箱只挂载当前Node的安装目录，目录内须有`npm`；只有单个`node`文件时门禁用例失败。

```sh
node --test test/any-agent.test.js test/headless.test.js test/headless-jobs.test.js test/evolve.test.js \
  test/headless-acceptance.test.js test/headless-jobs-acceptance.test.js test/evolve-acceptance.test.js
```

不在`npm test`的固定清单内；改动门禁或无头代码后单独运行。
