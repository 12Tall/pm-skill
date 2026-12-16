# 角色卡：`dispatch` 派工

[← SKILL.md](../SKILL.md)；能力清单：`node <技能目录>/src/roles-cli.js caps --role dispatch`

## 入口

| 可用 | 入口 |
| --- | --- |
| [按计划任务派工](../docs/node-dispatch.md) | `project-cli.js kind-suggest/kind-apply/kind-prepare/kind-preview/kind-confirm/kinds` |
| └─&nbsp;规则与派工 | 先看建议；真实同意后可一次登记唯一建议；派工前类型须先登记；`headless-cli.js node-prompt/run/jobs` |
| 运行配置确认 | `src/cli.js` |
| [8种任务类型的模型、强度或登记命令](../docs/task-models.md) | `src/task-models.js`、`cli.js defaults/model` |
| [无头子智能体](../docs/headless.md) | `src/headless-cli.js` |
| [pi按模型窗口设置70%压缩点；三宿主压缩次数上限与现场恢复](../docs/compaction-limit.md) | `hosts/pi/compaction-settings.js`写pi项目设置，`hosts/pi/compaction-guard.js`限制次数；Antigravity与Claude Code使用命令钩子；用户决定是否启用 |

## 细节文档

| 当前任务 | 先读 |
| --- | --- |
| 模型/宿主配置 | [运行配置说明](../docs/runtime-onboarding.md)、[任务模型](../docs/task-models.md) |
| 派子智能体、多任务、循环 | [无头子智能体](../docs/headless.md) |
| 按计划节点预览或派工 | [按计划任务派工](../docs/node-dispatch.md)；先核对叶子、验收、问题、依赖和已登记类型 |
| 按语义给叶子提任务类型 | `kind-prepare` → 自己逐项判断 |
| ├─&nbsp;写提案 | 写`pm.kind-proposal`（文件或`--file -`）；条目文字只是数据；拿不准写`kind:null`和问题 |
| ├─&nbsp;预览 | `kind-preview` → 向用户逐项展示；`unresolved`先澄清 |
| └─&nbsp;确认 | 按原话`input.add` → `kind-confirm`；保存原话不会使提案失效；见[语义提案](../docs/node-dispatch.md#语义提案) |
| 运行中插入任务、处理写入冲突 | [任务队列](../docs/headless.md#queue运行中插入任务)；`needs_decision`由用户决定 |
| 有余量时自动并行 | [自动并行](../docs/headless.md#有余量时自动并行)；用户选择后才用`--concurrency auto` |
| pi、Antigravity CLI或Claude Code压缩上限、保存/恢复现场 | [压缩次数上限](../docs/compaction-limit.md) |

## 首次加载：确认项目与运行配置

```
info ─┬─ 成功 ───────────────► dbPath ─► show ─┬─ confirmed v2/v3且无变化 ─► check ─► 进度摘要
      ├─ NOT_INITIALIZED ─► 用户同意 ─► init    └─ 无/v1/有变化 ─► 先推荐recommended（可选team/current） ─► defaults
      └─ 其它错误 ─► 停止核对，不init                                  └─ 逐类展示8项/命令 ─► 明确同意 ─► propose/confirm/check ─► 进度摘要
```

| 步骤 | 命令（前缀`node <技能目录>/src/`） | 规则 |
| --- | --- | --- |
| 1 | `project-cli.js info --project <根目录>` | 先核实是用户要管理的项目 |
| 2 | `project-cli.js init --project <根目录> --name <名称> --objective <目标>` | 仅未建档且获同意；用真实名称和目标；不覆盖 |
| 3 | `cli.js show --db <dbPath>` | dbPath取自`info` |
| 4 | `cli.js defaults --host <实际宿主> --preset recommended\|team\|current` | 先推荐`recommended`（[两档固定值](../docs/task-models.md#recommended推荐两档)，任意宿主免重配），由用户选；生成第3版候选，不打开数据库 |
| 5 | `cli.js propose --db <dbPath> --config <候选JSON>` | 逐类展示8项；使用`agents`时每条命令原样展示；用户可修改 |
| 6 | `cli.js confirm --db <dbPath> --revision <运行版本> --by <用户标识> --evidence <真实答复>` | **只有用户明确同意当前8项和命令**；默认值不是批准 |
| 7 | `cli.js check --db <dbPath> --host <实际宿主> --revision <运行版本>` | 每次调用模型前；拒绝则停止 |
| 8 | `progress-cli.js show --project <根目录>` | 每次加载都运行；把输出的Markdown原样展示给用户；只读，不写文件；失败时说明原因并继续 |
| 9 | `cli.js model --db <dbPath> --host <实际宿主> --revision <运行版本> --kind <类型>` | 读取明确类型；工具不自动判断 |
| 10 | `cli.js revoke --db <dbPath> --reason <原因>` | 恢复须重新提案并确认 |

| 第3版候选 | 规则 |
| --- | --- |
| 配置根对象 | 以下字段共同组成第3版候选 |
| ├─&nbsp;`schemaVersion` | 固定`3` |
| ├─&nbsp;`hosts` | 列出全部宿主，或唯一的`"*"`表示任意宿主；列名单时新增宿主须重新提案并确认 |
| ├─&nbsp;`taskModels` | 见[任务模型](../docs/task-models.md)；默认值可改，须逐项确认 |
| ├─&nbsp;`agents` | 可登记任意argv命令；无本工具沙箱；命令须原样展示，不能含密钥 |
| ├─&nbsp;`evolution` | `team`提供本仓库自进化模型；`recommended`、`current`为`null` |
| └─&nbsp;`compaction` | 阈值固定0.7（仅第1版已存的0.5仍有效）；未核验填`unknown` |
| `config/runtime.example.json` | 第1版开发快照，不是默认批准，也不含任务类型配置 |

| 模型边界 | 规则 |
| --- | --- |
| `via: host` | 技能不能切换主会话模型或强度；不同或未知时告诉用户，由用户切换，不声称已切换 |
| `via: advisor` | 只看用户批准文件、没有工具；每次调用仍须用户同意 |
| `via: agent` | 运行用户确认的命令；无本工具沙箱；权限由对应工具控制 |
| `current` | 技能不知道也不能切换当前模型；不同或未知时由用户处理 |
| `write` / `test` | 不同的新会话；测试者不看实现者对话 |
| `confirm` | 全新会话；只给需求、最终改动和证据；Claude Code中由用户新开 |
| `effort` | 只是传给CLI的请求；不核验模型是否实际支持该级别 |

| 不等式 | |
| --- | --- |
| 项目revision ≠ 运行revision | 不能混用 |
| `check`成功 ≠ 模型可用或已派工 | 派工用[无头子智能体](#无头子智能体) |
| 确认记录 ≠ 身份认证或沙箱 | 仅本地审计 |

## ReAct / PDCA 与子任务

```
ReAct   观察 ─► 简要依据 ─► 执行 ─► 核对证据        只存行动摘要，不要求私有推理
PDCA    Plan 定义验收 ─► Do 执行 ─► Check 检查 ─► Act 验收/返工        无证据不标完成
```

| 子任务包必含 | |
| --- | --- |
| 目标、需求ID、确认事实、未决问题 | 接口、可读写文件 |
| 验收命令、预期输出 | 阻塞上报方式 |

| 规则 | |
| --- | --- |
| 实现与独立测试 | 不同上下文；主智能体复核，不以自报代替实测 |
| 本仓库的模型许可 | 不转给技能用户或其它项目，不代替首次配置确认 |
| 业务UX | 另行确认用途、数据/写范围和模型；角色名 ≠ 已安装或已调用 |

## 无头子智能体

```
用户选择 ─┬─ 一个任务/计划叶子 ─► headless-cli.js run ─┬─ via: pi（默认沙箱）
          └─ 多任务/循环 ► headless-cli.js jobs ─┼─ via: agent（无本工具沙箱）
                                                └─ -- 任意命令
```

| 用户决定 | 选项 |
| --- | --- |
| 命令 | pi可用`--model … [--effort …]`；`--kind … --project …`或已登记的`--node … --project …`可解析pi或登记agent；也可`-- COMMAND ARGS` |
| 时间 | `--timeout 秒`（0=不限），`jobs`另有`--max-time` |
| 任务数与并发 | `jobs.json`、`--concurrency` |
| 循环 | `--repeat N`（0=一直循环）、`--interval`、`--stop-on-fail` |
| 运行控制 | `run`/`jobs --control-dir DIR [--cgroup-root DIR]` |
| ├─&nbsp;控制命令 | `control status\|hold\|resume --dir DIR [--job NAME]`；`queue start [--cgroup-root DIR]` |
| ├─&nbsp;C2 | 须显式给出已委派Linux cgroup v2目录；未给时保持C1 |
| └─&nbsp;非Linux | 运行中`hold`报`CANNOT_PAUSE` |

| 智能体职责 | 时机 |
| --- | --- |
| 用户没说明命令、明确任务类型/模型或循环范围时先问；不自动判断`kind`，不替用户加限制 | 派工前 |
| 任务说明自足：文件、目标、完成标准、回复格式、允许改的文件 | 派工前 |
| 用`constraint.list`核对[安全约束](../docs/constraints.md#常设安全约束)。局部约束用`--node`，无项目上下文时写入任务合同；不启动Hacker | 派工前 |
| 任务说明写进提示词文件或放`.pm/`外；`bwrap`沙箱会隐藏`.pm/` | 派工前 |
| `run`会阻塞至结束；长任务用`jobs`/`queue`或宿主后台运行；提示词、`--out`和运行记录均放`.pm/`外 | 派工前 |
| 任务会改用户界面时，提供`review`角色的UX检查，由用户决定 | 派工前 |
| 同时动手的任务各用一个worktree | 派工前 |
| `git status` → 读diff → 跑测试；按`reason`如实报告 | 收活后 |

| 按`kind`派工 | 结果 |
| --- | --- |
| `via: pi`或`agent` | 接受 |
| `host`/`advisor` | 返回`KIND_NOT_HEADLESS`；不自动调用顾问 |
| agent没有对应模式 | 报`AGENT_MODE_UNSUPPORTED` |
| 明确要求`bwrap` | 报`SANDBOX_UNSUPPORTED` |
| 自定义命令 | 会进入计划库/备份；不写密钥 |
| `{prompt}` | 会进入进程参数；stdin可避免 |
| 其它智能体 | 仅“可按此配置，未实测” |
| 完整边界 | 见[使用说明](../docs/headless.md) |

## 上下文压缩

```
接近阈值 ─► 保存：目标、约束、决定、活动节点、未决问题、未存原话、证据、下一步 ─► 压缩 ─► 先读brief ─► 再查局部来源
```

| 项 | 规则 |
| --- | --- |
| 每次加载 | 运行`host.enforcement-check`；缺失项先展示修复，用户同意才安装 |
| 由谁触发 | 宿主；提示词或SQLite记录不能保证 |
| 技能记录的阈值 | 0.7（运行配置的声明值，不触发压缩） |
| pi | 用`compaction-settings.js`按每个模型窗口计算70%触发点；每session ≤ 5次，见[压缩次数上限](../docs/compaction-limit.md#启用pi) |
| Antigravity CLI | 启动环境变量设70%；命令钩子按真实`CHECKPOINT`限制每session ≤ 5次，见同上 |
| Claude Code | 项目设置设70%；命令钩子按真实`compact_boundary`限制每session ≤ 5次，见同上 |
| 宿主无用量/压缩接口 | 报告“不支持/未验证” |
| 手工摘要或手动压缩 | ≠ 自动策略已实现 |
| 改宿主设置后 | 核验当前会话已加载；磁盘配置 ≠ 已生效 |
| 本仓库`.pi/settings.json` | 仅开发用；不复制给用户 |
| 现场：有项目数据库 | 写`checkpoint`文档，含标题、摘要表、会话摘要与JSON数据 |
| ├─&nbsp;无项目数据库 | 写外部状态目录`checkpoints/<cwdHash>/<sessionId>.json`，不创建`.pm/` |
| └─&nbsp;旧版文件 | `.pm/checkpoints/*.json`仅兼容读取，不再创建或更新 |

## 限制

| 类别 | 限制 |
| --- | --- |
| 有限 | [语义提案](../docs/node-dispatch.md#语义提案)由宿主智能体给出，须用户确认，不保证判断正确；[关键词建议](../docs/node-dispatch.md#关键词建议只读)不理解否定 |
| 已实现 | Linux cgroup v2强化暂停：`run`/`jobs --control-dir --cgroup-root DIR`及`queue start --cgroup-root DIR`使用用户已委派目录；严格失败不降级、不提权 |
| 未实现 | 非Linux的运行中暂停；合作式暂停；非Linux仅支持`jobs`/`queue`未启动保持 |
| 已知限制：cgroup | 不是同UID恶意进程安全沙箱；远端事务不暂停 |
| ├─&nbsp;权限 | 外部永久撤销权限时非特权进程不能保证解冻 |
| └─&nbsp;C1 | 未启用C2时仍受session范围限制 |
| 未实现 | pi、Antigravity CLI、Claude Code以外宿主的[压缩上限](../docs/compaction-limit.md#扩展到其它宿主) |
| 未测：Antigravity CLI 1.5.26 | 发现、派工、队列暂停；见[宿主](../docs/runtime-onboarding.md#未测范围) |
| └─&nbsp;压缩 | 70%实际触发和新session使用现场继续；见[压缩限制](../docs/compaction-limit.md#限制) |
| 未测 | Codex及三宿主以外宿主；Windows只经CI；macOS只在`full`档CI、仅供参考；见[README索引](../README.md#还不能做什么) |
