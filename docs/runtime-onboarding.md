# 跨宿主首次运行配置

```
本工具：保存配置与确认        不做：启动智能体 · 请求模型 · 改宿主设置 · 触发压缩
```

| 要求 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0，无需`npm install`；验证范围见[T-004](reports/004-node-compatibility.md) |
| 宿主 | 能运行Node并读取SKILL.md；核心不依赖pi SDK |
| 已验证 | 仅下表所列显式加载与最小项目流程；不是完整宿主适配 |
| 未验证 | 交互式 UI、自动技能发现、派工、Claude Code 压缩、Codex 与其它宿主、Windows、macOS |

## 跨宿主限定流程（2026-12-08）

| 项 | 结果 |
| --- | --- |
| 共同条件 | Linux x64；Node.js 26.13.1；技能提交 `4ef372f`；合成项目；沙箱；打印模式 |
| 共同通过范围 | 显式加载技能、创建项目、确认运行配置、保存 1 条请求、1 个问题和 2 个任务，并在新上下文只读恢复 |
| pi | 1.8.0；`/skill:pm-skill`；`gpt-5.6-sol`；首轮未通过（请求自相矛盾，且一条验收过严）；启动前修正这两处后第二轮通过 |
| Claude Code | 2.1.337；`/pm-skill`；`claude-sonnet-5-5`；首轮通过 |

## 状态机

```mermaid
stateDiagram-v2
  [*] --> pending: propose
  pending --> confirmed: confirm（当前revision + 用户证据）
  pending --> revoked: revoke
  confirmed --> revoked: revoke
  confirmed --> pending: propose（新revision）
  revoked --> pending: propose（新revision）
```

| 命令 | 规则 |
| --- | --- |
| `propose` | 每次revision + 1，内容相同也是；旧确认失效 |
| `confirm` | 只接受当前pending版本；过期或重复则拒绝 |
| `check` | confirmed ∧ 版本一致 ∧ 宿主一致；不验证凭据、模型可用性、调度或压缩 |
| `revoke` | 清除确认，保留历史；恢复须重新提案 |
| 全部写入 | 与审计同一事务 |

宿主、模型或调度改变 → 重新`propose`并确认。

`confirmedBy`与`confirmationEvidence`是审计信息，不是身份认证：能运行CLI的本地程序也能写入。只在用户明确答复后记录。

## CLI

```
project-cli.js info ─► dbPath ─► cli.js --db <dbPath>      同一文件，独立的表与revision
```

| 步骤 | 命令（在技能目录运行） |
| --- | --- |
| 帮助 | `node src/cli.js --help` |
| 生成第2版候选 | `node src/cli.js defaults --host <实际宿主>`（不打开数据库） |
| 提案 | `node src/cli.js propose --db /path/to/project/.pm/project.sqlite --config runtime-v2.json` |
| 查看 | `node src/cli.js show --db /path/to/project/.pm/project.sqlite` |
| 历史 | `node src/cli.js history --db /path/to/project/.pm/project.sqlite` |
| 用户确认后 | `node src/cli.js confirm --db /path/to/project/.pm/project.sqlite --revision 1 --by '<用户标识>' --evidence '<真实确认原文或引用>'` |
| 调用模型前 | `node src/cli.js check --db /path/to/project/.pm/project.sqlite --host pi --revision 1` |
| 选择任务类型 | `node src/cli.js model --db /path/to/project/.pm/project.sqlite --host pi --revision 1 --kind write` |
| 撤销 | `node src/cli.js revoke --db /path/to/project/.pm/project.sqlite --reason '<真实撤销原因>'` |

| 易错点 | 规则 |
| --- | --- |
| `--revision` | 取自`cli.js show`，不是项目`info` |
| `--db` | 用本项目的dbPath；除`model`外，指向别处可能新建文件；`model`在文件不存在时拒绝且不创建 |
| `.pm/demo-runtime.sqlite` | T-001历史演示库，不迁移、不继承确认 |

| 结果 | stdout | stderr | 退出码 |
| --- | --- | --- | --- |
| 成功（除`defaults`） | 单行JSON | 空 | 0 |
| `defaults`成功 | 格式化多行JSON | 空 | 0 |
| 失败（含未知命令/选项） | 空 | 单行error JSON | 非0 |

`--help`不加载SQLite、不建库。Node 22的SQLite实验性提示只在CLI初始化时过滤，其它warning保留。

### 可替换配置

```mermaid
flowchart LR
  D[defaults] --> S[逐类展示8项] --> E[用户修改] --> P[propose] --> C[明确答复后confirm]
```

首次使用第2版时，先把8类候选逐项给用户看；默认值不是批准。完整规则见[按任务类型配置模型](task-models.md)。

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `schemaVersion` | `1` / `2` | 第1版不自动升级；第2版必有`taskModels` |
| `host` | 宿主标识 | 按实际填写 |
| `scheduler` `implementer` `tester` | `{provider, model}` | 仍供自进化循环使用，不覆盖`taskModels` |
| `taskModels` | 8个固定任务类型 | 每项`{via,provider,model,effort}`；由用户逐项确认 |
| `dispatchMode` | `host` / `manual` | 只记录偏好 |
| | `external-cli` | 供[本仓库的自进化循环](evolution.md)使用，要求host为`pi` |
| `compaction.threshold` | `0.7` | 新提案只接受此值；仅第1版已存的`0.5`仍可读取、确认与检查，直到重新提案 |
| `compaction.capability` | `unknown` / `supported` / `unsupported` | 声明；写`supported`不会启用压缩 |

`via: host`不能让技能切换主会话模型或强度；当前值不同或未知时由用户切换。`confirm`使用全新会话；`write`与`test`使用不同会话。顾问仍须每次单独同意。

不放API key、token或endpoint凭据。未声明字段会被拒绝。配置文件是数据，不当命令执行。

## 加载方式

| 宿主 | 方式 |
| --- | --- |
| pi | `pi --skill /绝对路径/pm-skill/SKILL.md`；项目设置是否加载由pi项目信任决定 |
| 支持Agent Skills的工具 | 安装**整个目录**，保留相对布局 |
| 其它 | 让宿主读取`SKILL.md`，用相同CLI；可靠性须在该工具验证 |

可移植的是说明、数据格式与CLI，不是子智能体调度或自动压缩。

## 本仓库开发用 70% 压缩设置

| 需求 | 状态 |
| --- | --- |
| 用量达到70%时压缩 | 已配置；真实pi进程 + 本地假模型：190399不触发，190400触发 |
| 每session ≤ 5次、到上限提醒并保存现场 | 已实现，见[压缩次数上限](compaction-limit.md) |

$$\text{触发：} \text{contextTokens} > \text{contextWindow} - \text{reserveTokens} = 272000 - 81601 = 190399$$

```
0 ─────────────────────── 190400 (70%) ───────── 272000
     正常使用              └─► 压缩，保留最近20000
```

| 项 | 值 |
| --- | --- |
| 模型窗口 | `gpt-6-astra`、`gpt-5.6-sol`均为272000（`pi --list-models`） |
| 设置位置 | `.pi/settings.json`，仅本仓库开发用 |
| 检查时机 | pi的上下文检查点，不是逐token |
| 加载 | 新子进程`--approve`；已运行的会话`/reload`或重启 |
| 须重新核验 | 窗口或模型改变、全局覆盖、宿主拒绝项目设置 |

| T-002期间的观察（当时设置为50%） | 能证明 | 不能证明 |
| --- | --- | --- |
| 约50.8%时旧进程未载入新设置；reload/compact后有compaction记录且用量下降 | 发生过压缩 | 由阈值自动触发；其它宿主支持 |
