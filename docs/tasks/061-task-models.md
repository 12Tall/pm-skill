# T-061：按任务类型配置模型

来源：`U-MODEL-BY-TASK-KIND`、`U-TASK-MODELS-APPROVED`。

```
defaults ─► 用户修改 ─► propose ─► 用户确认 ─► confirm ─► model / run --kind / jobs的kind
```

## 任务类型与默认值

| 类型（固定顺序） | 含义 | 默认模型 | 强度 |
| --- | --- | --- | --- |
| `understand` `design` `plan` | 理解、设计、规划 | `anthropic/claude-opus-5-5` | `high` |
| `write` `test` | 编写、测试 | `openai-codex/gpt-5.6-sol` | `high` |
| `review` `conclude` | 审查、结论 | `openai-codex/gpt-6-astra` | `high` |
| `confirm` | 最后确认 | `anthropic/claude-opus-5-5` | `high` |

默认值只是建议；没有确认就不能用来派工。

## 运行配置第2版

`schemaVersion: 2` = 第1版的全部字段（规则不变，`threshold`只接受`0.7`）+ 必填的`taskModels`。

| 项 | 规则 |
| --- | --- |
| `taskModels` | 普通对象，恰好8个键，即上表的类型 |
| 每项 | 恰好`{via, provider, model, effort}`；`provider` `model`规则同第1版 |
| `via` | `pi`=无头pi；`host`=宿主的主会话；`advisor`=[Claude顾问](../claude-advisor.md) |
| `via: pi` | `provider/model`须符合`headless.js`的模型格式 |
| `via: advisor` | `provider`须为`anthropic`，`model`须符合`advisor.js`的模型格式；只允许`understand` `design` `plan` `review` `conclude` `confirm` |
| `effort` | `low` `medium` `high` `xhigh` `max` |
| 不合法 | `INVALID_CONFIG` |
| 第1版 | 提案、读取、确认、检查、历史、备份恢复逐项不变；不自动升级 |
| 保存 | 沿用现有运行配置的表、版本号与状态机；不加表，不改`pm_runtime_schema`版本 |
| `scheduler` `implementer` `tester` | 第2版仍保留，只供[自进化循环](../evolution.md)；不与`taskModels`互相覆盖 |
| 旧版本的技能 | 读不了第2版配置，会报错；写入说明 |

## `src/task-models.js`

不在模块加载时import SQLite；不import pi SDK。

| 导出 | 说明 |
| --- | --- |
| `TASK_KINDS` | 冻结的8个类型 |
| `EFFORT_LEVELS` | 冻结的5个强度 |
| `defaultTaskModels(host)` | 返回新对象；`host`为`claude-code`时4个Opus类型的`via`为`host`，其它宿主为`advisor`；其余类型总是`pi` |
| `selectTaskModel(profile, kind)` | 输入`cli.js show`形状的配置记录，返回`{kind, via, provider, model, effort, revision}` |
| `resolveTaskModel({project, kind})` | 只读打开`project`现有的`.pm/project.sqlite`再调用上一项；不建库、不改库 |

| 错误码 | 条件（按此顺序） |
| --- | --- |
| `INVALID_ARGUMENT` | 参数或类型不合法 |
| `NOT_INITIALIZED` | 项目没有数据库 |
| `RUNTIME_NOT_READY` | 没有配置，或状态不是`confirmed` |
| `TASK_MODELS_NOT_CONFIGURED` | 已确认的是第1版 |

## `cli.js`新命令

| 命令 | 输出 |
| --- | --- |
| `defaults --host HOST` | 一份可直接`propose`的第2版配置，格式化JSON；不打开数据库。`dispatchMode`为`host`，`scheduler`为`openai-codex/gpt-6-astra`，`implementer` `tester`为`openai-codex/gpt-5.6-sol`，`compaction`为`{0.7, unknown}` |
| `model --db PATH --host HOST --revision N --kind KIND` | 先做与`check`相同的检查，再输出`selectTaskModel`的结果，单行JSON；数据库不存在时报错，不新建文件 |

`--help`列出两个命令，其余命令不变。

## 强度

| 位置 | 规则 |
| --- | --- |
| `headless.js`的pi任务 | 可选`effort`；有则在`--model M`后紧接`--thinking EFFORT`，没有则参数与现在逐项相同 |
| `headless-cli.js run` | 可选`--effort`，只用于pi写法；与`-- COMMAND`同用→`INVALID_ARGUMENT` |
| `jobs` `queue`的pi任务 | 可选`effort`；命令任务带它→与现有未知字段相同的错误 |
| `advisor.js`请求 | 可选`effort`；有则`--model M`后紧接`--effort EFFORT`，并计入摘要与预览。没有则规范化结果、摘要、参数与现在逐字节相同 |
| 取值 | 上面5个；其它→该处现有的参数错误码 |

## 按类型派工

| 项 | 规则 |
| --- | --- |
| `headless-cli.js run` | `--kind KIND --project ROOT`代替`--model`；与`--model`、`--effort`或命令写法同用→`INVALID_ARGUMENT`；`--kind`与`--project`须同时出现；`--mode`仍必填 |
| `jobs` `queue`的任务文件 | 任务用`kind` + `project`（绝对路径）代替`model`；与`model`或`effort`同用→拒绝 |
| 何时解析 | `run`：启动前。`jobs`：整份文件在启动第一个任务前解析一次，全部成功才开始。`queue`：加入时解析，写入队列的是得到的`model`与`effort`，以后改配置不影响已加入的任务 |
| `via`不是`pi` | `KIND_NOT_HEADLESS`，不启动任何进程；不自动调用顾问 |
| 配置问题 | 用上面的错误码，不启动任何进程 |
| 结果 | `run`、`jobs`的结果在按类型派工时另含`kind`与`effort`；其它情况的输出形状不变 |
| 模型不可用 | 照现有规则失败；不换模型、不降强度 |
| 不含`kind`的用法 | 行为不变，也不加载SQLite |

## 说明文档

新建`docs/task-models.md`（以表和图为主），并更新`docs/headless.md`、`docs/claude-advisor.md`、`docs/runtime-onboarding.md`、`SKILL.md`、`README.md`的相应处。须写明：

| 项 | 内容 |
| --- | --- |
| 首次使用 | 把8类默认值逐类给用户看，用户可改，得到明确答复后才`confirm` |
| `via: host` | 技能不能切换主会话的模型或强度。智能体对照已知的当前模型与强度，不同或不知道时告诉用户，由用户切换；不声称已切换 |
| `confirm` | 总用新会话，不带前面步骤的对话；在Claude Code里由用户新开会话。只给需求、最终改动和证据 |
| `write`与`test` | 不同会话；测试者不看实现者的对话 |
| `advisor` | 只看用户批准的文件，没有工具；每次调用都须用户同意，配置确认不代替它 |
| 任务类型 | 由派工者写明，不自动判断 |
| 强度 | 是传给CLI的请求；模型可能不支持某一级，由CLI处理，本工具不核验实际强度 |
| 未验证 | 真实模型在各强度下的表现、Claude CLI的真实`--effort`调用 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/task-models.js` `src/runtime-config.js` `src/cli.js` `src/store.js` `src/headless.js` `src/headless-cli.js` `src/headless-jobs.js` `src/headless-queue.js` `src/advisor.js` `src/advisor-cli.js`（只限预览的`effort`） `test/task-models.test.js` `docs/task-models.md` `docs/headless.md` `docs/claude-advisor.md` `docs/runtime-onboarding.md` `SKILL.md` `README.md`；已有测试中与本契约直接冲突的期望值（如帮助文字）只改冲突处 |
| 独立测试 | `test/task-models-acceptance.test.js` |

测试只用合成项目和假的`pi`、`claude`可执行文件，不调用模型。至少覆盖：第1版逐项不变、第2版的备份与恢复、未确认与已撤销、三种`via`、强度参数位置、没有强度时参数和顾问摘要不变、队列加入后改配置、失败时没有启动进程。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| 顾问`preview`的强度 | 请求含`effort`时，预览在`model`之后另有顶层字段`effort`，值与请求相同；不含时预览逐字节不变。`run`的输出形状不变 |
