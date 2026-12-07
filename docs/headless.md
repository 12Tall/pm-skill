# 无头子智能体与自进化

两个独立入口：

- `src/headless-cli.js`：把**一个**任务派给无头子智能体，只读或动手。
- `src/evolve-cli.js`：本技能的自进化循环，一条命令处理计划库里的**一项**。

派工方式参考 [nagi-studio/skills team](https://github.com/nagi-studio/skills/tree/main/skills/rookie/team)（MIT）。完整接口见[T-026契约](tasks/026-headless-evolution.md)。

## 前提

- Linux，`bwrap`（bubblewrap，需支持`--tmp-overlay`）和`pi`在PATH中，pi已登录所用模型。缺少沙箱时直接报错，不会改为无沙箱运行。
- 目前只接入pi。其它CLI返回`UNSUPPORTED_CLI`，不猜参数。
- 调用模型会消耗用户额度，派工前须有用户对模型和用途的确认，见[运行配置](runtime-onboarding.md)。

## 派一个任务

子智能体只看得到任务说明。写清要读的文件、要做什么、完成标准、回复格式；动手的活再写明只许改哪些文件。只写现象，不写猜测。

```sh
node src/headless-cli.js run --model openai-codex/gpt-5.6-sol --mode read-only \
  --cwd /绝对路径/工作树 --prompt-file /绝对路径/任务.txt --out /绝对路径/报告.md
```

- `read-only`：只有读取类工具，并且目录由操作系统以只读挂载。
- `write`：可以改`--cwd`内的文件。请给它单独的Git worktree，不要给主检出。
- 同时派几个时，各用各的worktree，文件不重叠。审代码换一个上下文，最好换一个模型。
- 退出0才是成功：要求进程正常结束、会话已结束、模型正常停止、实际模型等于请求模型、有回复内容。退出2表示子智能体失败，看`reason`；退出1表示参数或环境错误。
- 这个入口**不检查改了哪些文件**。收活后自己看`git status`并跑测试。自进化循环会自动检查。

## 自进化：一条命令一个循环

```sh
SKILL_HOME='/绝对路径/干净的技能目录'
PROJECT='/绝对路径/被改进的仓库'
node "$SKILL_HOME/src/evolve-cli.js" eligible --project "$PROJECT" --root IMPR-ROOT
node "$SKILL_HOME/src/evolve-cli.js" cycle --project "$PROJECT" --root IMPR-ROOT --push
```

`eligible`只列出可选项，不调用模型。`cycle`依次执行：规划模型选一项 → 实现模型写代码 → 另一上下文写测试 → 代码运行门禁 → 规划模型验收 → 提交、推送、回写计划库。门禁或验收不通过时最多返工一次，然后停止。

`--push`才会推送到`origin/main`并快进本地main；不带时停在本地分支`evolve/<runId>`。用`--node ID`指定一项，`--timeout`设每个子智能体的秒数。

| 状态 | 含义 | 计划库 |
| --- | --- | --- |
| `delivered` | 已推送并核对远端SHA | 整项完成时转`done`，否则保留状态并记录 |
| `ready` | 通过检查，未要求推送 | 只记录 |
| `needs_user` | 规划模型认为需要用户决定 | 新增待答问题，用`next`查看 |
| `rejected` | 越界、返工后仍不通过，或疑似含密钥 | 节点转`blocked` |
| `worker_failed` | 模型或进程出错，见`phase`、`reason` | 只记录 |
| `baseline_failed` | 改动前测试就不通过 | 只记录 |
| `stale_remote` / `push_failed` | 远端已变 / 推送被拒，未强推 | 只记录 |
| `no_work` | 没有可选项 | 不变 |

除`delivered`外，工作成果留在`evolve/<runId>`分支，日志在`.pm/evolve/<runId>/`（不入Git）。

同一项目同时只能有一个循环。进程被强制杀死后会留下空目录`.pm/evolve/lock`，确认没有循环在运行后再删除它，并用`git worktree prune`清理登记。

### 循环不能做的事

- 不能改自己的门禁（`src/headless*.js`、`src/evolve*.js`）、已有测试、`package.json`、`AGENTS.md`、CI、`.pm/`、`.pi/`。这些由人改。
- 不能碰主检出里未提交的文件。
- 不强推，不发release，不确认工作量，不替用户回答问题。
- 新测试放在`test/evolved/`，之后每个循环都会全部重跑。`npm test`的固定清单不变。

### 让下一轮用上新版本

循环运行的是`SKILL_HOME`里的代码，不会在运行中替换自己。技能目录是本仓库的克隆时：

```sh
git -C "$SKILL_HOME" pull --ff-only
```

## 测试

```sh
node --test test/headless.test.js test/evolve.test.js test/headless-acceptance.test.js test/evolve-acceptance.test.js
```

不调用真实模型。宿主允许bubblewrap时会实际运行沙箱用例。这些文件不在`npm test`的固定清单里，修改门禁代码后须单独运行。

## 安全边界

沙箱清空环境变量，隐藏用户主目录、SSH与GitHub凭据、真实计划库；门禁测试在断网沙箱中运行；对pi配置目录的写入只进内存。

仍然存在的风险：子智能体需要联网调用模型，也能读到pi自己的登录凭据，理论上可以把看到的内容发出去。密钥扫描只识别常见形状。测试和模型验收都可能漏掉错误，而`--push`会直接公开到远端main；需要人工把关时不要带`--push`。若pi在沙箱内刷新登录凭据，新凭据不会写回宿主，登录失效时在宿主重新登录。
