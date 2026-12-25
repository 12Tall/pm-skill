# 上手：加载技能并管理一个项目

```mermaid
flowchart LR
  A["1 取得技能"] --> B["2 加载检查"] --> C["3 选项目/建档"] --> D["4 确认运行配置"] --> E["5 需求→计划"] --> F["6 工作量与进度"]
  E -.可选.-> G["7 派子智能体"]
```

| 变量 | 指向 | 示例 |
| --- | --- | --- |
| `SKILL_HOME` | 技能安装目录 | `/opt/pm-skill` |
| `PROJECT` | 被管理的项目 | `/home/me/my-app` |

## 1. 取得干净的技能目录

| 要求 | 值 |
| --- | --- |
| Node.js | ≥ 22.13.0；见[各平台验证范围](../README.md#运行要求与验证范围) |
| 依赖 | 无，不需要`npm install` |
| 来源 | 已审查的提交，不是随意的HEAD，也不是开发工作区 |

在本仓库的克隆里运行；目标必须是新目录，其父目录已存在：

```sh
node scripts/install.js install --ref '<已审查交付的完整提交ID>' --to '/绝对路径/新的-pm-skill'
```

更新、换回上一版、核对文件见[安装、更新与回滚](install.md)。

```
<技能目录>/                        <目标项目>/
├── SKILL.md      智能体入口        └── .pm/project.sqlite   该项目自己的数据库
├── package.json  ESM声明
├── src/          CLI与核心
├── hosts/        宿主扩展（pi，可选）
├── config/ docs/ 示例配置与协议
└── examples/ scripts/ test/   可选，不会自动运行
```

| 不要复制 | 原因 |
| --- | --- |
| 整个开发工作区 | 可能含未验收候选 |
| `.pm/` `.pi/` `AGENTS.md` | 开发数据与开发设置 |
| 只有`SKILL.md` | 缺少代码 |

## 2. 加载与检查

| 宿主 | 让宿主找到技能 | 本次明确加载 |
| --- | --- | --- |
| pi | `pi --skill /绝对路径/新的-pm-skill/SKILL.md` | 输入`/skill:pm-skill` |
| Claude Code | 将完整技能安装到`~/.claude/skills/pm-skill` | 输入`/pm-skill` |
| 其它 | 按其技能规范安装整个目录 | 让宿主读取安装目录的`SKILL.md` |

宿主须能读文件、运行命令、与用户交互。先用本机CLI的`--help`核对示例参数，不按软件版本猜。建档后按[CLI与命令复用](cli-reuse.md)记录。以下命令不创建数据库：

```sh
SKILL_HOME='/绝对路径/新的-pm-skill'
node --help
node "$SKILL_HOME/src/project-cli.js" --help
node "$SKILL_HOME/src/cli.js" --help
```

### 让被管理的仓库自动加载

以已建档的仓库为例。新项目先完成下方第3、4步。不要复制开发仓库的配置或数据库。

| 目标 | 配置 | 作用和边界 |
| --- | --- | --- |
| 通用接入 | `project-setup-cli.js setup`预览规则区块与标准`mcpConfig` | 默认不写；写入须明确同意 |
| pi | 通用入口转调pi适配，维护技能、扩展、MCP与70%设置 | 保留原字段和用户内容 |
| Codex | 登记项目级 `$pmp` | 不安装压缩守卫 |
| Claude Code / Antigravity | 通用入口合并规则区块与项目钩子 | Windows只返回钩子不支持，不影响规则预览 |
| 每次直接带上全文 | pi启动入口用下方`--append-system-prompt`方式 | 不依赖模型选择技能；每次占用正文上下文 |

```sh
SKILL_HOME=/opt/pm-skill
PROJECT=/home/me/my-app
# 通用预览，不写文件。按实际宿主选择generic、codex、pi、claude-code或antigravity。
node "$SKILL_HOME/src/project-setup-cli.js" setup --project "$PROJECT" --host pi --skip-models
# 核对规则区块、mcpConfig与宿主配置，取得明确同意后写入。
node "$SKILL_HOME/src/project-setup-cli.js" setup --project "$PROJECT" --host pi --skip-models --write
```

| 宿主 | 默认指令文件 | 另维护 |
| --- | --- | --- |
| `generic` | `AGENTS.md` | 只返回标准`mcpConfig` |
| `pi` | `AGENTS.md` | `.pi/settings.json`、`.pi/mcp.json`；可省略`--skip-models`查询窗口 |
| `codex` | `AGENTS.md` | `.agents/skills/pmp/SKILL.md`、`.codex/hooks.json` |
| `claude-code` | `CLAUDE.md` | `.claude/skills/pmp/`（mod）、`.claude/settings.local.json` |
| `antigravity` | `AGENTS.md` | 与 Codex 共用 pmp，另有 `.agents/hooks.json`、`.agents/plugins/pmp/`；用`AGY_CLI_AUTO_COMPACT_OVERRIDE=70% agy`启动 |

配置含本机绝对路径，是否加入`.gitignore`由用户决定。

在项目根目录启动pi，核实目录可信后授予项目信任；已有会话用`/reload`。

若要求每次都提供正文，可用下面的命令启动pi。先看`pi --help`，确认支持追加文件。已在`skills`登记同一路径时可省略`--skill`，不要用覆盖系统提示的选项替代追加。

```sh
pi --help
# 先确认上述帮助列出了所需选项。可将下一行设为自己的启动入口，SKILL_HOME指向已审查的技能目录。
test -r "$SKILL_HOME/SKILL.md" && pi --skill "$SKILL_HOME/SKILL.md" --append-system-prompt "$SKILL_HOME/SKILL.md"
```

| 宿主 | 约定注入时机 | 另需配置 |
| --- | --- | --- |
| [pi](compaction-limit.md#启用pi) | 每次`before_agent_start` | 一键接入会查询窗口；`trigger70: unknown`表示仍须按当前窗口核验 |
| [Claude Code](compaction-limit.md#启用claude-code) | 启动、恢复、清空、压缩后的`SessionStart` | 生成钩子配置并合并到`.claude/settings.local.json` |
| [Antigravity CLI](compaction-limit.md#启用antigravity-cli) | 会话开始及每次压缩后的首次调用 | 合并`.agents/hooks.json`并设置启动环境变量 |

```sh
SKILL_HOME=/opt/pm-skill
PROJECT=/home/me/my-app
# 按实际宿主选择 pi、claude-code 或 antigravity。
node "$SKILL_HOME/src/host-check-cli.js" check --project "$PROJECT" --host pi
```

检查只读。返回的修复建议须逐项展示并取得同意，不能直接执行。

**验证**：从目标仓库新开会话，不提技能名，问“上次做到哪了？哪些任务可以开始？”核对技能路径、本项目查询、原话保存和实时进度。直接追加时无需再读一遍正文。

守卫可以拦截超限压缩，但不会代替智能体保存原话或取得同意。配置检查不证明每条约定都执行了。

## 3. 选择项目，读取或建档

先确认：项目根目录已存在、名称、目标、读写范围、Git已忽略`.pm/`。

```sh
PROJECT='/绝对路径/被管理的项目'
node "$SKILL_HOME/src/project-cli.js" info --project "$PROJECT"
```

```mermaid
flowchart TD
  I[info] -->|成功| R["使用返回的revision与dbPath<br/>不再init"]
  I -->|NOT_INITIALIZED| Y{用户同意建档?}
  Y -->|是| N[init]
  Y -->|否| S[停止]
  I -->|其它错误| X["核对路径/权限/版本<br/>不要init"]
  N --> G{gitIgnored}
  G -->|true| B[brief、next]
  G -->|false| A["停止；请用户把.pm/<br/>加入.gitignore"]
  G -->|null| C["说明无法检查Git忽略状态"]
  C --> B
  R --> B
```

```sh
node "$SKILL_HOME/src/project-cli.js" init --project "$PROJECT" --name '用户确认的名称' --objective '用户确认的目标'
node "$SKILL_HOME/src/project-cli.js" brief --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" next --project "$PROJECT"
```

| `init`结果 | 后续动作 |
| --- | --- |
| `gitIgnored: true` | 继续`brief`、`next` |
| `gitIgnored: false` | 停止，请用户把`.pm/`加入`.gitignore`；CLI不会代改 |
| `gitIgnored: null` | 说明无法检查Git忽略状态，再继续读取 |

| 注意 | 规则 |
| --- | --- |
| 已有项目 | `init`不覆盖 |
| 由其它版本或候选写过的库 | 先核对兼容性 |
| 示例、种子、开发库 | 不导入真实项目 |

## 4. 确认运行配置

```mermaid
stateDiagram-v2
  [*] --> pending: propose
  pending --> confirmed: confirm（用户真实同意）
  confirmed --> pending: 宿主/调度/模型改变，重新propose
  pending --> revoked: revoke
  confirmed --> revoked: revoke
  revoked --> pending: propose
```

前缀`node "$SKILL_HOME/src/cli.js"`；`<dbPath>`取自上一步`info`。首次先推荐`recommended`（也可选`team`或`current`），由用户选，再生成第3版候选：

| 步骤 | 命令 |
| --- | --- |
| 读取 | `show --db <dbPath>` |
| 生成候选 | `defaults --host <当前宿主> --preset recommended\|team\|current`（不打开数据库） |
| 展示确认 | 逐类展示8项；若有`agents`，每条命令原样展示 |
| 提案 | `propose --db <dbPath> --config <候选JSON>` |
| 用户同意后 | `confirm --db <dbPath> --revision <运行版本> --by <用户标识> --evidence <真实答复>` |
| 调用模型前 | `check --db <dbPath> --host <实际宿主> --revision <运行版本>` |
| 撤销 | `revoke --db <dbPath> --reason <原因>` |

| 易错点 | 规则 |
| --- | --- |
| `config/runtime.example.json` | 只说明格式，不是默认批准 |
| 项目revision与运行revision | 两套版本，不通用 |
| `--db`指向别处 | 可能创建文件，不用来探测路径 |
| `check`通过 | 只证明配置一致，不证明模型可用或已运行 |
| 未变化的已确认v2/v3配置 | 不重复询问 |
| 多个宿主 | 全部写入`hosts`；新增宿主须重新提案并确认 |
| `current` | 技能不知道也不能切换当前模型；`write`、`test`和`confirm`仍须隔离新会话 |
| 自定义命令 | 无本工具沙箱；会进入计划库/备份；不要写密钥；`{prompt}`会出现在进程参数中，stdin可避免 |
| 旧技能 | 不能读取第3版配置，会报错 |

字段见[运行配置协议](runtime-onboarding.md)和[任务模型](task-models.md)。第3版配置不自动安装或启用压缩适配；当前三宿主方式见[压缩次数上限](compaction-limit.md)。

## 5. 原话 → 澄清 → 计划 → 核对

```mermaid
flowchart LR
  B["brief + next"] --> I["input.add<br/>原话"] --> Q["question.add<br/>一次问一个"] --> A["用户回答<br/>input.add + question.answer"] --> N["node.add / update"] --> P[apply] --> C["brief / tree 核对"]
  P -->|STALE_REVISION| B
```

结构模板：替换全部ID、原话、来源和版本，不能直接重放。

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存实际来源并整理待澄清计划",
  "changes": [
    {"op":"input.add","id":"U-EXAMPLE","kind":"user","text":"<逐字引用本轮用户原话>","source":"<可追溯对话引用>"},
    {"op":"question.add","id":"Q-EXAMPLE","text":"<一个尚未得到答案的问题>","inputId":"U-EXAMPLE"},
    {"op":"node.add","id":"P-EXAMPLE","title":"<候选工作项>","category":"需求","state":"blocked","inputId":"U-EXAMPLE","questionIds":["Q-EXAMPLE"]}
  ]
}
```

```sh
node "$SKILL_HOME/src/project-cli.js" apply --project "$PROJECT" --file "$PROJECT/.pm/change.json"
node "$SKILL_HOME/src/project-cli.js" brief --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" next --project "$PROJECT"
```

| 事实类型 | 来源 |
| --- | --- |
| `confirmed` | 用户原话 |
| `observed` | 工具或实测记录 |
| `proposed` | 建议 |

| 进入状态 | 条件 |
| --- | --- |
| `in_progress` | 有验收条件 ∧ 无待答问题 |
| `done` | 上述条件 ∧ 有核验过的证据 ∧ 后代全部`done`或`cancelled` |

| 现象 | 处理 |
| --- | --- |
| `truncated: true` | 还有未列出的内容，按需查`tree` / `input` / `history` |
| `STALE_REVISION` | 重读并复核变更，不只改版本数字 |
| 任何失败 | 整批回滚；不报告成功 |
| 父子关系 | 只是分类，不是依赖；依赖用[`dependencies` / `impact`](project-database.md#只读依赖与影响查询) |

字段与门禁见[项目数据协议](project-database.md)。

## 6. 工作量与进度

$$\text{进度} = \frac{\sum \text{points}(\text{done叶子})}{\sum \text{points}(\text{未取消叶子})} \times 100\%$$

```
workload.propose ──► 展示点数与理由 ──► 用户确认 ──► workload.confirm ──► progress
```

| 查询 | 命令 |
| --- | --- |
| 一个叶子 | `node "$SKILL_HOME/src/project-cli.js" workload --project "$PROJECT" --id '<叶子ID>'` |
| 进度 | `node "$SKILL_HOME/src/project-cli.js" progress --project "$PROJECT"` |

| `status` | 能报告百分比吗 |
| --- | --- |
| `ready` | 能 |
| `missing_weights` | 不能，有叶子没有确认点数 |
| `scope_conflict` | 不能，取消范围有冲突 |
| `empty` | 不能，没有可计算的叶子 |

| 点数规则 | |
| --- | --- |
| 取值 | 1 / 2 / 3 / 5 / 8，只给叶子；8点优先拆分 |
| 含义 | 相对规模，不是工时 |
| 缺项 | 不填默认值，不用已知部分推算 |
| 取消 | 排除并保留原因 |
| 100% | 已登记的叶子完成，不等于全部目标交付 |

详见[工作量协议](workload.md)。

## 7. 可选

| 想要 | 看 / 运行 |
| --- | --- |
| 用网页查看计划 | [HTML任务视图](html-view.md) |
| 用网页查看仓库文件 | [HTML仓库视图](repo-view.md) |
| 备份或恢复计划 | [备份与恢复](backup.md) |
| 派子智能体、批量任务、循环 | [无头子智能体](headless.md) |
| 查看尚不能做什么 | [README](../README.md#还不能做什么) |
| 验证证据清单模块 | 见下方命令 |
| 其它测试 | [测试入口指南](testing.md)；在干净技能目录运行，不在开发树用通配 |

```sh
cd "$SKILL_HOME" && node --test --test-reporter=tap test/evidence-inventory.test.js test/evidence-inventory-acceptance.test.js
```

需要尚未交付的功能时：保存需求 → 说明限制 → 确认范围；不调用未验收候选。
