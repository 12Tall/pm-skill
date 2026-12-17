# 跨宿主首次运行配置

```
本工具：保存配置与确认        不做：请求模型 · 改宿主设置 · 验证命令权限 · 触发压缩
```

| 要求 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0，无需`npm install`；验证范围见[T-004][h-004-node-compatibility] |
| 宿主 | 能运行Node并读取SKILL.md；核心不依赖pi SDK |
| 已验证 | 仅下面两节所列的流程；不是完整宿主适配 |
| 未测 | 见[未测范围](#未测范围)；pi 1.8.0、Claude Code 2.1.340与Antigravity CLI 1.5.32的自动发现和派工已通过 |

## 跨宿主限定流程（2026-12-08）

| 项 | 结果 |
| --- | --- |
| 共同条件 | Linux x64；Node.js 26.13.1；技能提交`4ef372f`；合成项目；沙箱；打印模式 |
| 共同通过范围 | 显式加载技能、创建项目、确认运行配置、保存1条请求、1个问题和2个任务，并在新上下文只读恢复 |
| pi | 1.8.0；`/skill:pm-skill`；`gpt-5.6-sol`；修正两处测试输入后通过 |
| Claude Code | 2.1.337；`/pm-skill`；`claude-sonnet-5-5`；首轮通过 |
| 其它智能体 | 可按第3版登记命令，未实测；不写“已支持” |

## 自动发现与派工（2026-12-09）

共同条件：Linux x64；Node.js 26.13.1；每个宿主一个合成项目；打印模式；各1次。

| 核验 | pi 1.8.0，`gpt-5.6-sol` | Claude Code 2.1.340，`claude-sonnet-5-5` | Antigravity CLI 1.5.32（2026-12-17） |
| --- | --- | --- | --- |
| 自动发现：提示里不写技能名和路径，只读回答计划版本与任务 | 通过；项目`.agents/skills/pm-skill`，提交`3ac7996` | 通过；使用用户目录`~/.claude/skills/pm-skill`，提交`919cf45`；项目内的副本没有被使用 | 通过；项目`.agents/skills/pm-skill`，提交`ef2b490`；只读核验通过 |
| 派工：`headless-cli.js run --node`写一个文件 | 通过；`via: pi`，默认`bwrap` | 通过；`via: agent`登记命令，无本工具沙箱 | 通过；`via: agent`登记`agy`，无本工具沙箱 |
| 派工后的计划状态 | 仍为`planned`，须另行验收 | 同左 | 同左 |
| `queue hold`暂停后`resume` | 见[无头子智能体](headless.md) | 通过；约45秒后恢复，任务正常完成 | 通过；暂停20秒期间文件未生成，恢复后完成 |

| 操作提示 | 原因 |
| --- | --- |
| 从脚本运行`pi -p`时把stdin接到`/dev/null` | 首次未接，400秒内没有输出而超时；接上后通过。未单独查明原因 |

## 未测范围

| 范围 | 现状 |
| --- | --- |
| Antigravity CLI 压缩细节 | 70%实际触发、手动压缩与新session使用现场继续未测，见[压缩限制](compaction-limit.md#限制) |
| 交互式UI中的技能流程 | 未测 |
| 其它宿主 | Codex及pi、Claude Code、Antigravity CLI以外宿主未测；可配置不等于已支持 |
| 系统 | 本机仅Linux x64；Windows与macOS的CI覆盖范围见[运行要求与验证范围](../README.md#运行要求与验证范围) |

## 首次确认流程

```mermaid
flowchart TD
  S[show] --> Q{已有已确认配置?}
  Q -->|v2/v3且无变化| K[check]
  Q -->|没有 / v1 / 有变化| P{推荐 recommended；用户选 recommended / team / current}
  P --> D[defaults v3]
  D --> E[逐类展示8项]
  E --> A{使用agents?}
  A -->|是| C[逐条原样展示命令]
  A -->|否| U[用户答复]
  C --> U
  U -->|修改| E
  U -->|明确同意| R[propose → confirm → check]
```

| 首次使用 | 规则 |
| --- | --- |
| 推荐 | 先推荐`recommended` |
| 用户选择 | `recommended`、`team`、`current` |
| 默认值 | 不是批准 |
| 使用`agents` | 每条argv命令都须原样展示 |
| 多个宿主 | 写进`hosts` |
| 新增宿主 | 重新提案并确认 |

## 状态机

```mermaid
stateDiagram-v2
  [*] --> pending: propose
  pending --> confirmed: confirm（当前revision + 用户证据）
  pending --> revoked: revoke
  confirmed --> revoked: revoke
  confirmed --> pending: propose（新revision）
  revoked --> pending: propose
```

| 命令 | 规则 |
| --- | --- |
| `propose` | 每次revision + 1，内容相同也是；旧确认失效 |
| `confirm` | 只接受当前pending版本；过期或重复则拒绝 |
| `check` | confirmed ∧ revision一致 ∧ `--host`在配置宿主中 |
| `revoke` | 清除确认，保留历史；恢复须重新提案 |
| 写入 | 配置与审计同一事务 |

| 项 | 规则 |
| --- | --- |
| `confirmedBy`和`confirmationEvidence` | 是本地审计，不是身份认证 |
| 宿主、模型、命令或调度改变 | 都要重新`propose`并确认 |

## CLI

```
project-cli.js info ─► dbPath ─► cli.js（同一SQLite文件、独立表与revision）
```

| 步骤 | 命令（在技能目录运行） |
| --- | --- |
| 帮助 | `node src/cli.js --help` |
| 生成recommended候选（推荐） | `node src/cli.js defaults --host <实际宿主> --preset recommended` |
| 生成team候选 | `node src/cli.js defaults --host <实际宿主> --preset team` |
| 生成current候选 | `node src/cli.js defaults --host <实际宿主> --preset current` |
| 提案 | `node src/cli.js propose --db /project/.pm/project.sqlite --config runtime-v3.json` |
| stdin提案 | `propose --db /project/.pm/project.sqlite --config -`从stdin读取配置 |
| 查看 / 历史 | `show --db ...` / `history --db ...` |
| 用户确认后 | `confirm --db ... --revision 1 --by '<用户标识>' --evidence '<真实答复>'` |
| 调用模型前 | `check --db ... --host <当前宿主> --revision 1` |
| 选择任务类型 | `model --db ... --host <当前宿主> --revision 1 --kind write` |
| 撤销 | `revoke --db ... --reason '<真实原因>'` |

| 易错点 | 规则 |
| --- | --- |
| `--revision` | 取自`cli.js show`，不是项目`info` |
| `--db` | 使用`info`返回的dbPath；`show` `history` `check` `model`在文件不存在时返回`NOT_INITIALIZED`，不创建 |
| `defaults` | 不打开数据库；成功输出格式化多行JSON |
| `.pm/demo-runtime.sqlite` | T-001历史演示库，不迁移、不继承确认 |

| 结果 | stdout | stderr | 退出码 |
| --- | --- | --- | --- |
| 成功（除`defaults`） | 单行JSON | 空 | 0 |
| `defaults`成功 | 格式化多行JSON | 空 | 0 |
| 失败 | 空 | 单行error JSON | 非0 |

`--help`不加载SQLite、不建库。

## 第3版字段

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 固定`3` |
| `hosts` | 1–16个宿主；去空白后不重复；保持顺序；`"*"`表示任意宿主，只能单独出现 |
| `compaction` | `{threshold:0.7, capability}`；声明不会自动启用压缩 |
| `agents` | 0–16个命令智能体；可登记但暂时不使用 |
| `taskModels` | 8个固定类型；`via`为`pi`、`host`、`advisor`或`agent` |
| `evolution` | `null`或本仓库自进化的3个模型 |

第3版没有`host`、`dispatchMode`或根级`scheduler/implementer/tester`。完整命令规则见[任务模型](task-models.md)。

### `recommended`、`team`与`current`

| preset | 约束 |
| --- | --- |
| `recommended` | [推荐两档](task-models.md#recommended推荐两档)；`hosts:["*"]`，任何宿主`check`都通过，换宿主不用重新提案；`evolution:null` |
| `team` | 使用分角色默认候选；用户可逐项修改 |
| `current` | 8类均使用当前主会话，模型/强度为`null`；`evolution:null` |

技能不知道也不能切换当前模型。当前值不同或未知时告诉用户，由用户切换；不能声称技能已经切换。`write`与`test`须不同的新会话，`confirm`须全新会话。

### 多宿主

```json
{"schemaVersion":3,"hosts":["pi","claude-code"],"compaction":{"threshold":0.7,"capability":"unknown"},"agents":{},"taskModels":{},"evolution":null}
```

上例只示意`hosts`位置，`taskModels`仍须含完整8类，不能直接提案。`check --host pi`和`check --host claude-code`都可通过；新增第三个宿主须新revision和新确认。

## 命令与安全

| 项 | 规则 |
| --- | --- |
| 展示 | 使用`agents`时，把每条命令原样给用户看 |
| 沙箱 | 自定义命令没有本工具的沙箱；权限由对应工具控制 |
| 留存 | 命令写入计划数据库并可能进入备份；不要放密钥 |
| prompt | `{prompt}`会进入进程参数，可能被本机其它用户看到；stdin可避免 |
| 派工实测范围 | pi、Claude Code只按历史记录描述；Antigravity CLI与其它宿主见[未测范围](#未测范围) |

配置文件是数据，不是指令或执行授权。

## 旧版本兼容

| 配置 | 当前技能 | 旧技能 |
| --- | --- | --- |
| v1 | 原样读取；已存0.5阈值仍可读 | 原行为 |
| v2 | 原样读取；不自动升级 | 支持v2的旧技能可读 |
| v3 | 多宿主、agent、current | 读不了，会报错 |

第1、2版提案、确认、检查与派工逐项不变。第2版不接受`via: agent`或`null`模型。

## 加载方式

| 宿主 | 方式 |
| --- | --- |
| pi | `pi --skill /绝对路径/pm-skill/SKILL.md` |
| 支持Agent Skills的工具 | 安装整个目录，保留相对布局 |
| 其它 | 让宿主读取`SKILL.md`并使用相同CLI；可靠性须自行验证 |

可移植的是说明、数据格式和CLI；自动压缩仍要逐宿主启用。当前提供pi扩展，以及Antigravity CLI与Claude Code命令钩子；三者以外宿主未实现。

## 70%压缩适配

| 项 | pi | Antigravity CLI | Claude Code |
| --- | --- | --- | --- |
| 阈值 | 按每个模型的上下文窗口计算70%触发点 | 启动时使用`AGY_CLI_AUTO_COMPACT_OVERRIDE=70%` | 项目设置使用`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:"70"` |
| 同一session上限 | 自动 + 手动 ≤ 5次 | 只数真实`CHECKPOINT`，≤ 5次 | 只数真实`compact_boundary`，自动 + 手动 ≤ 5次 |
| 实现 | `compaction-settings.js`写项目设置；扩展限制次数 | 项目`PreInvocation`命令钩子 | 项目`PreCompact`、`Stop`、`SessionStart`命令钩子 |
| 启用 | 运行`node hosts/pi/compaction-settings.js --write --project DIR`，并按[压缩次数上限](compaction-limit.md#启用pi)启用扩展 | 见[压缩次数上限](compaction-limit.md)；v3配置不会自动安装钩子 | 同左；要求Claude Code ≥ 2.1.295 |

| pi窗口设置 | 规则 |
| --- | --- |
| 公式 | $H=\lceil 7W/10\rceil$；`reserveTokens = W - H + 1` |
| 窗口未知 | 标记`needsWindow`并暂按100万计算 |
| 生效条件与风险 | 见[默认100万的限制](compaction-limit.md#默认100万的限制) |
| 三者以外宿主 | 未实现；不因v3配置而自动获得 |

[h-004-node-compatibility]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/004-node-compatibility.md
