# T-062：任务模型适用于任意智能体

来源：`U-ANY-AGENT`、`U-ANY-AGENT-APPROVED`。基础：[T-061](061-task-models.md)；本契约与它冲突时以本契约为准。

```
任意宿主 ─► kind ─► 已确认的第3版配置 ─┬─ host     当前主会话
                                       ├─ pi       无头pi
                                       ├─ advisor  Claude顾问
                                       └─ agent    用户登记的任意命令（新增）
```

## 运行配置第3版

| 根字段（恰好这些） | 规则 |
| --- | --- |
| `schemaVersion` | `3` |
| `hosts` | 1–16个宿主名；每个的规则同第1版`host`（去首尾空白后1–80字符）；去空白后不得重复；保持顺序 |
| `compaction` | 同第2版（只接受`0.7`） |
| `agents` | 普通对象，0–16项；可以为空；允许登记但未使用 |
| `taskModels` | 恰好8类，见下 |
| `evolution` | `null`，或恰好`{scheduler, implementer, tester}`，每项规则同第1版；只供本仓库的[自进化循环](../evolution.md) |

没有`host`、`dispatchMode`和根级的`scheduler` `implementer` `tester`。不合法一律`INVALID_CONFIG`。沿用现有表、版本号、状态机、历史、备份与恢复；不加表，不改`pm_runtime_schema`版本。第1、2版的提案、读取、确认、检查、派工逐项不变，不自动升级。

### `agents`

| 项 | 规则 |
| --- | --- |
| 名称 | `/^[a-z0-9][a-z0-9-]{0,39}$/`；查找只认自有属性（如`constructor`未登记时不算存在） |
| 值 | 恰好`{commands}`；`commands`为普通对象，只含`read-only`、`write`中的一个或两个 |
| 每条命令 | 1–64个字符串的稠密数组；每个元素≤4096字符、不含NUL；第一个元素去空白后非空，且不含下面任何占位符 |
| `{prompt}` | 至多一个，且须为整个元素；嵌在更长的元素里→拒绝。没有它时任务说明经stdin传入 |
| `{provider}` `{model}` `{effort}` | 可出现在元素的任何位置、可多次，按字面替换 |
| 其它花括号文字 | 原样保留 |

替换只做一遍，替换得到的值和任务说明都不再扫描。不经过shell。

### `taskModels`每项

| `via` | 恰好这些键 | 规则 |
| --- | --- | --- |
| `pi` `advisor` | `via, provider, model, effort` | 同第2版 |
| `host` | 同上 | 同第2版；另允许`provider` `model` `effort`三者同为`null`，表示“当前会话正在用的模型与强度”；只有部分为`null`→拒绝 |
| `agent` | `via, agent, provider, model, effort` | `agent`须在`agents`中；8类都可用；`effort`为5级之一；`provider`与`model`各须符合`/^[A-Za-z0-9][A-Za-z0-9._:\/@\[\]-]{0,199}$/` |

第2版不接受`via: agent`，也不接受`null`。

## 读取与检查

| 入口 | 第3版 |
| --- | --- |
| `cli.js check`、`model`（`assertConfirmed`） | `--host`等于`hosts`中任一项即通过；否则`HOST_MISMATCH`。比较规则和检查顺序同现在 |
| `selectTaskModel` `resolveTaskModel` | 返回`{kind, via, provider, model, effort, revision}`；`via: agent`时在`via`后另有`agent`和`commands`（新对象，修改它不影响配置） |

## `cli.js defaults --host HOST [--preset PRESET]`

总是输出第3版：`hosts`为`[HOST]`，`compaction`为`{0.7, unknown}`，`agents`为`{}`。

| `PRESET` | `taskModels` | `evolution` |
| --- | --- | --- |
| `team`（未给时） | `defaultTaskModels(HOST)`，与T-061逐项相同 | T-061`defaults`的三个模型 |
| `current` | 8类都是`{via:"host", provider:null, model:null, effort:null}` | `null` |

其它值→`INVALID_ARGUMENT`。仍是格式化JSON、不打开数据库。`defaultTaskModels(host)`不变。

## 按类型派工（`run` `jobs` `queue`）

| 项 | `via: agent`时 |
| --- | --- |
| 命令 | 由`--mode`（任务的`mode`，仍必填）选`commands`中的一条；没有该模式→`AGENT_MODE_UNSUPPORTED`，不启动任何进程 |
| 执行 | 按现有命令任务执行（环境、超时、输出、退出码、找不到程序的规则都相同） |
| `cli` | 按`kind`派工时`jobs` `queue`的`cli`改为可省略。明确写了`cli: pi`或`--cli pi`而`via`不是`pi`→`KIND_NOT_HEADLESS` |
| `sandbox` | 不加沙箱。明确要求`bwrap`→`SANDBOX_UNSUPPORTED`，不启动任何进程；省略或`none`可以 |
| 任务说明 | 必填，长度限制同pi任务；`promptFile`仍每轮重新读取 |
| `read-only` | 只是选命令，本工具不能保证只读；冲突判断按命令任务处理：没有`writes`时视为可能写整个`cwd` |
| 解析时机 | 同T-061。`queue`加入时保存替换好的命令（保留`{prompt}`占位），以后改配置不影响它 |
| 替换后再扫描 | 不发生：命令里由占位符换来的文字不会再被替换，任务说明为`{model}`之类的文字时原样传入 |
| 结果 | 另含`kind`、`effort`、`agent`；所选命令不含`{effort}`时`effort`为`null`，因为没有传给它。`via: pi`的结果形状不变 |

| 错误顺序 | |
| --- | --- |
| 1 | 现有的参数与任务文件检查 |
| 2 | T-061的配置错误 |
| 3 | `KIND_NOT_HEADLESS` |
| 4 | `AGENT_MODE_UNSUPPORTED` |
| 5 | `SANDBOX_UNSUPPORTED` |

`via: pi`：省略`cli`等于`pi`，其余逐项不变（含默认`bwrap`）。`via: host` `advisor`→`KIND_NOT_HEADLESS`。`jobs`中任何一项出错，整份都不启动。

## 自进化循环

| 已确认的配置 | 要求 |
| --- | --- |
| 第1、2版 | 不变：host `pi`、`external-cli` |
| 第3版 | `evolution`不为`null`即可，不看`hosts`；`null`→`RUNTIME_NOT_READY` |

循环仍只用pi启动子智能体。本机没有pi时按现有规则失败。

## 文档

更新`docs/task-models.md`、`docs/runtime-onboarding.md`、`docs/headless.md`、`docs/getting-started.md`、`docs/evolution.md`、`SKILL.md`、`README.md`，以表和图为主。须写明：

| 项 | 内容 |
| --- | --- |
| 首次使用 | 先问用户选`team`还是`current`，再逐类展示并得到明确答复；用`agents`时把每条命令原样给用户看 |
| 多个宿主 | 在`hosts`里列出；新增宿主要重新提案并确认 |
| `current` | 技能不知道也不能切换当前模型；`write`与`test`、`confirm`仍须不同的新会话 |
| 登记命令的示例 | 用虚构的`my-agent`，注明参数以该工具的文档为准；不写未核实的真实工具参数 |
| 安全 | 自定义命令没有本工具的沙箱；权限由那个工具控制；命令会存入计划库并可能出现在备份中，不要写密钥；用`{prompt}`时任务说明会出现在进程参数里，本机其他用户可能看到，用stdin可避免 |
| 支持程度 | 实测过的宿主照现有记录；其它智能体写“可按此配置，未实测”，不写“已支持” |
| 旧版本的技能 | 读不了第3版，会报错 |
| 不含 | pi以外宿主的自动压缩 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/runtime-config.js` `src/task-models.js` `src/cli.js` `src/store.js` `src/headless.js` `src/headless-cli.js` `src/headless-jobs.js` `src/headless-queue.js` `src/task-conflict.js` `src/evolve.js`（只限读取配置） `test/any-agent.test.js` 上节列出的文档；`test/task-models.test.js` `test/task-models-acceptance.test.js`和其它已有测试中与本契约直接冲突的期望值（如`defaults`的版本、帮助文字）只改冲突处 |
| 独立测试 | `test/any-agent-acceptance.test.js` |

测试只用合成项目和假的可执行文件，不调用模型。至少覆盖：第1、2版不变；第3版的提案、确认、撤销、历史、备份与恢复；多宿主；两种`preset`；`agents`每条校验；占位符（含不再扫描、shell特殊字符原样传入、stdin）；三种派工入口；错误顺序与未启动进程；队列加入后改配置；自进化读取第3版配置。
