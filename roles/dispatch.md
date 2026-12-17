# 角色卡：`dispatch` 派工

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role dispatch`

能力卡是公开接口真源；本卡只做路由。完整配置、派工、队列和压缩规则见[派工完整细则](../docs/dispatch-role-details.md)。

## 决策表

| 情形 | 决策 | 入口 / 细则 |
| --- | --- | --- |
| 每次加载 | 优先`session.boot`聚合M1–M6；不可用时按`info/show/progress/update/intake/host-check`回退 | [首次加载](../docs/dispatch-role-details.md#首次加载确认项目与运行配置) |
| M5返回配置 | 即使`session.boot`已提供配置，仍须执行`git.issue-intake` | [Issue收件](../docs/git/issue-intake.md) |
| 无/v1/变化 | 首推`recommended`，也可选`team/current`；逐项展示8类与命令 | `runtime.defaults/propose/confirm` |
| 调模型前 | 每次执行`runtime.check`；拒绝即停 | `runtime.check` |
| 任务类型 | 先建议或语义提案；用户确认后登记；不自动判断 | [按节点派工](../docs/node-dispatch.md) |
| 单任务 | 明确模型/类型、时间、模式、目录、输出和任务合同后运行 | `headless.run` |
| 多任务/循环 | 用户决定并发、次数、间隔、总时限和失败策略 | `headless.jobs` |
| 运行中插入 | 冲突进入`needs_decision`；只暂停受影响任务 | `headless.queue` |
| 自动并行 | 用户选择后才用`--concurrency auto` | [自动并行](../docs/headless.md#有余量时自动并行) |
| 每次加载 | 运行`host.enforcement-check`；缺失项先展示修复，用户同意才安装 | [压缩上限](../docs/compaction-limit.md) |
| 接近70% | 先保存目标、约束、决定、活动节点、问题、未存原话、证据和下一步 | `compaction.checkpoint-latest` |
| 压缩后 | 先读brief，再查局部来源；每session最多5次 | [压缩上限](../docs/compaction-limit.md) |

## 运行配置门禁

| 项 | 规则 |
| --- | --- |
| v3 | `schemaVersion:3`；`hosts`为名单或唯一`"*"`；新宿主可能触发重确认 |
| `taskModels` | 8类逐项确认；宿主主会话模型不同或未知时由用户切换 |
| `agents` | argv原样展示；无本工具沙箱；不得含密钥 |
| `evolution` | 仅本仓库`team`可提供；其它为`null` |
| `compaction` | 新提案只接受0.7；已存0.5可读；未核验写`unknown` |
| revisions | 项目revision与运行revision不可混用；确认记录不是身份认证或沙箱 |

## 子任务合同

| 必含 | 门禁 |
| --- | --- |
| 目标、需求ID、事实、问题、接口、读写文件、验收命令、输出、阻塞上报 | 子智能体不提交/push；实现与测试分上下文；主智能体复核 |
| 约束与UX | 派工前查`constraint.list`；界面任务让用户决定是否做UX检查 |
| 收活 | `git status`→读diff→相关测试→按reason报告；自报不等于通过 |

## 能力边界

| 情形 | 处理 |
| --- | --- |
| `via: host/advisor` | 不是无头任务；不得声称已切换或自动调用 |
| 非Linux运行中暂停 | 报`CANNOT_PAUSE`；未启动队列仍可保持 |
| cgroup v2 | 仅用户已委派目录；严格失败，不提权、不降级 |
| 完整命令与限制 | [派工完整细则](../docs/dispatch-role-details.md) · [无头说明](../docs/headless.md) |
