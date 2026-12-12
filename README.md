# pm-skill

项目 / 计划管理技能：JavaScript CLI + 每项目一个SQLite。

```mermaid
flowchart LR
  U[用户原话] --> Q[逐项澄清] --> T[计划树] --> W[工作量确认] --> V[验收与证据] --> P[进度]
  T --> H["无头子智能体（可选）"] --> V
  DB[("目标项目/.pm/project.sqlite")] --- Q
  DB --- T
  DB --- V
```

| 我要… | 看 |
| --- | --- |
| 安装并开始 | [上手指南](docs/getting-started.md) |
| 让智能体加载 | [SKILL.md](SKILL.md) |
| 按角色查询能力（先角色、再能力卡） | [SKILL.md](SKILL.md#查询能力) |
| Git与代码平台（原gh-skill） | [git角色卡](roles/git.md) |
| 全部能力与边界 | [能力与边界](docs/capabilities.md) |
| 开发本仓库 | [开发说明](docs/development.md)、[AGENTS.md](AGENTS.md) |

## 现在能做什么

| 能力 | 入口 | 边界 |
| --- | --- | --- |
| 建档；保存原话、事实、澄清 | [项目数据与CLI](docs/project-database.md) | 必须指定目标项目；无全局库 |
| 计划树、状态/证据门禁、原子变更、简报 | [项目数据与CLI](docs/project-database.md) | 父子 ≠ 依赖；来源字段 ≠ 身份认证 |
| 叶子1/2/3/5/8点，汇总进度 | [工作量与进度](docs/workload.md) | 验收后才计完成；缺权重不给百分比 |
| 问题/风险台账：登记、关联任务、查询、显式关闭 | [问题/风险台账](docs/ledger.md) | 来源须真实；台账不计点，关闭不自动改变任务 |
| 证据核验：任务绑定到提交里的文件，以后查出变化 | [证据核验](docs/evidence-binding.md) | 真实读取Git；只说明有没有变，不说明测试通过或任务完成 |
| 计划数据库的备份、检查、恢复 | [备份与恢复](docs/backup.md) | 手动运行；不加密、不上传；恢复不删除旧库 |
| 无头子智能体 | [使用说明](docs/headless.md) | 任意命令、时限、并发、多任务、循环 |
| 零依赖stdio MCP：查询项目、受限写入、读取已确认运行配置 | [MCP服务](docs/mcp.md) | 不提供建档、运行配置确认、恢复或结构升级 |

完整列表见[全部能力与边界](docs/capabilities.md#现在能做什么)。

## 还不能做什么

| 类别 | 能力 / 范围 | 现状 |
| --- | --- | --- |
| 有限 | 按语义理解任务 | 提案由宿主智能体给出，须用户确认，不保证判断正确；[关键词建议](docs/node-dispatch.md#关键词建议只读)仍不理解否定 |
| 未实现 | 非Linux的运行中暂停；合作式暂停（C3） | 非Linux仅支持`jobs`/`queue`未启动保持 |
| 已知限制 | 暂停与cgroup边界 | [暂停限制](docs/headless.md#暂停限制) |
| 未实现 | pi、Antigravity CLI、Claude Code以外宿主的压缩上限 | 使用者可按[扩展说明](docs/compaction-limit.md#扩展到其它宿主)自行适配 |
| 未测 | Antigravity CLI 1.5.26–1.5.28 | [自动发现、派工、队列暂停](docs/runtime-onboarding.md#自动发现与派工2026-12-09)因429未测 |
| 未测 | 其它宿主 | Codex及pi、Claude Code、Antigravity CLI以外宿主见[未测范围](docs/runtime-onboarding.md#未测范围) |

完整列表见[全部能力与边界](docs/capabilities.md#还不能做什么)。

## 开始使用

```mermaid
flowchart LR
  A[已审查的提交] --> B[干净的技能目录] --> C[宿主加载SKILL.md] --> D[指定目标项目]
```

| 宿主 | 加载方式 |
| --- | --- |
| pi | `pi --skill /绝对路径/pm-skill/SKILL.md` |
| 支持技能的其它工具 | 按其规范加载整个目录 |
| 不支持自动发现的工具 | 让它读取`SKILL.md`，使用相同CLI |

| 路径 | 指向 |
| --- | --- |
| 脚本路径 | **技能安装目录** |
| `--project` | **被管理的项目** |

对智能体这样说：

> 请管理 `/绝对路径/我的项目`。先核实项目名称、目标和现有记录，逐项澄清需求；任何模型调用和工作量建议先按技能规则确认。

不经智能体手动试一次（临时目录，存原话 → 建任务 → 看进度）：

```sh
S=/绝对路径/pm-skill/src; P=$(mktemp -d)
node $S/project-cli.js init --project $P --name 试用 --objective 熟悉流程
cat > $P/.pm/b1.json <<'EOF'
{"expectedRevision":1,"actor":"me","reason":"第一条需求","changes":[
 {"op":"input.add","id":"U-1","kind":"user","text":"做一个待办CLI","source":"手动试用"},
 {"op":"node.add","id":"P-1","title":"待办CLI","inputId":"U-1"}]}
EOF
node $S/project-cli.js apply --project $P --file $P/.pm/b1.json
node $S/progress-cli.js show --project $P
```

批次字段见[SKILL.md](roles/pm.md#每轮需求与计划管理)。

## 运行要求与验证范围

| 项 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0，无需`npm install`，不依赖pi SDK |
| 已验证 | Linux x64，精确版本22.13.0与26.13.1 |
| Windows CI | 核心范围（计划库CLI、MCP、备份恢复、文档、进度）在22.13.0、26.13.1通过；无头暂停、沙箱、cgroup仅Linux，见[CI矩阵](docs/ci-matrix.md) |
| macOS CI | 不再测试（用户决定，2026-12-12）；最后通过 run 48816383421，见[CI矩阵](docs/ci-matrix.md) |
| 其它系统/版本 | 未验证 |

验证历史与测试命令见[开发说明](docs/development.md#验证历史与测试)。

## 数据、授权与交付

| 内容 | 上传 / 打包 |
| --- | --- |
| `.pm/`数据库、会话、凭据、日志 | **否** |

| 项 | 规则 |
| --- | --- |
| Git忽略 | 先确认目标项目忽略`.pm/`；CLI不替你修改 |
| 配置、批准记录、SHA、审计 | 不是认证，不是沙箱 |
| 备份/搬迁 | 用[备份与恢复](docs/backup.md)；不直接复制活跃WAL库 |
| 结构升级 | 用[结构版本升级](docs/schema-upgrade.md)；展示影响并获用户明确同意，先关闭其它使用者 |
