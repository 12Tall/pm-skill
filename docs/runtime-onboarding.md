# 跨宿主首次运行配置

## 范围

该增量只管理配置与确认，不启动智能体、不发送模型请求、不修改宿主全局设置。核心代码不依赖 pi SDK；能运行 Node.js、读取 SKILL.md 的工具可复用相同协议。尚未对 Claude Code、Codex 等工具完成真实端到端适配验证。

Node.js 要求 >=22.13.0（原生 `node:sqlite`）；Linux x64的22.13.0和26.13.1均已通过107项回归，见[T-004验收](reports/004-node-compatibility.md)。其它版本/系统仍需核验。无需 npm install。模型名称与调度方式是可替换的数据，不是硬编码执行策略。

## 状态机

```text
无配置 ──propose──> pending ──confirm(当前revision+用户证据)──> confirmed
                      │                                     │
                      └──────────── revoke ─────────────────┘
                                         │
                                         v
                                      revoked

任意已有状态 ──propose(新revision)──> pending
```

- `propose` 每次递增版本，包括配置内容相同的情况，并取消旧确认。
- `confirm` 仅允许确认当前 pending 版本，拒绝过期版本或重复确认。
- `check` 验证 confirmed 状态、预期版本和实际宿主是否一致。它不验证凭据、模型可用性、调度能力或自动压缩生效状态。
- 宿主、模型或调度配置改变时重新 propose 和确认；不能沿用旧配置的确认。
- `revoke` 清除确认，保留历史；恢复需要新提案。
- 修改和对应审计在同一 SQLite 事务里提交。失败操作不得污染状态或审计。

`confirmedBy` 和 `confirmationEvidence` 是用户对话的审计信息，不是经过密码验证的身份。能直接写数据库或调用 CLI 的本地程序也能写确认；本工具不是访问控制边界。技能执行者必须只在用户明确回复后记录确认。

## CLI

每项目独立数据库已确认。先按 [项目数据说明](project-database.md) 建档，使用项目 `info` 返回的 dbPath 作为运行配置的 `--db`，共享 `.pm/project.sqlite`，但使用独立表与 revision。以下命令在技能目录运行，项目根路径需替换成真实值：

```sh
node src/cli.js --help
node src/cli.js propose --db /path/to/project/.pm/project.sqlite --config config/runtime.example.json
node src/cli.js show --db /path/to/project/.pm/project.sqlite
node src/cli.js history --db /path/to/project/.pm/project.sqlite
```

向用户展示配置后，只在收到真实确认时执行（版本取自运行配置 show，不是项目 info；占位符须替换）：

```sh
node src/cli.js confirm --db /path/to/project/.pm/project.sqlite --revision 1 --by '<用户标识>' --evidence '<真实确认原文或引用>'
node src/cli.js check --db /path/to/project/.pm/project.sqlite --host pi --revision 1
node src/cli.js revoke --db /path/to/project/.pm/project.sqlite --reason '<真实撤销原因>'
```

T-001 使用过的 `.pm/demo-runtime.sqlite` 仅是历史独立演示库，不自动迁移或继承其确认。原运行配置 CLI 仍接受显式 --db，可能建立配置表/文件，并不自行实施项目 CLI 的路径布局防护；技能必须先核对项目，再使用其 dbPath，不能随意指向全局或别的项目库。

成功stdout输出单行JSON、正常路径stderr为空；失败stderr为单行error JSON并返回非零退出码。Node22已知的原生SQLite实验性提示仅在CLI初始化窄窗口处理，不依赖全局静音；其它warning及直接库API行为保留，外部注入的warning不属于默认输出保证。不要使用退出码不可靠的纯文本解析判断成功。未知命令、选项或无效参数应失败；`help` 不加载SQLite或创建数据库。

### 可替换配置

复制并编辑 `config/runtime.example.json`，例如将 host 改成目标宿主标识，设置实际主模型 / 实现模型 / 测试模型与 dispatchMode。不要放入 API key、token 或 endpoint 凭据；未声明字段会被拒绝。配置文件来自用户时仍应视为不可信数据，不能当成命令执行。

- `dispatchMode`: `host` / `manual` / `external-cli`。`external-cli`供[本仓库的自进化循环](evolution.md)使用，并要求host为`pi`；另两种只是记录偏好，没有对应调度器。
- `compaction.threshold`: 固定 `0.5`。
- `compaction.capability`: `unknown` / `supported` / `unsupported`。这是能力声明；写成 supported 也不会自动启用压缩，必须由适配层实测。

## 加载方式与兼容边界

- pi：可显式使用 `pi --skill /绝对路径/pm-skill/SKILL.md`。是否允许读取项目配置仍由 pi 项目信任决定。
- 其他支持 Agent Skills 的工具：按该工具的技能安装方式安装**整个目录**，保留 SKILL.md、src、config、docs 的相对布局。
- 不支持 Agent Skills 自动发现的工具：显式让宿主读取 `SKILL.md`，通过相同 CLI 操作。是否能可靠执行该协议需要在目标工具里验证。
- 当前可移植的是说明、数据格式与 Node CLI，不是对子智能体调度 / 自动压缩全部等效支持的承诺。

## 本仓库开发用 50% 压缩设置

注册表核实 `openai-codex/gpt-6-astra` 和 `openai-codex/gpt-5.6-sol` 的 contextWindow 均为 272000。

pi 触发式为 `contextTokens > contextWindow - reserveTokens`。本仓库 `.pi/settings.json` 设置 reserveTokens=136001，因此整数用量从 136000（50%）起满足条件，保留最近 20000 tokens。

该机制在 pi 的上下文检查点触发，不保证在一次大工具输出或模型生成过程中逐 token 检查。新子进程显式使用 `--approve` 加载项目配置；已经运行的主会话需要 `/reload` 或重启。模型窗口改变、改用其他模型、全局模型覆盖或宿主拒绝加载项目设置，都必须重新核验，不能延用“已生效”的结论。

本增量没有提供通用自动压缩适配器。T-002 开发中确实观察到主会话约 50.8% 时旧进程未载入新设置，已明确暂停并请用户 reload/compact；续接时观察到真实 compaction 记录和用量下降。该记录证明发生了压缩，不证明它由 50% 自动阈值触发，更不能作为其他宿主已经支持的证据。
