# pm-skill

JavaScript 项目 / 计划管理技能，以**每项目独立 SQLite** 保存需求、事实、澄清与分类计划树。

- 私有仓库：<https://github.com/12Tall/pm-skill>
- 可移植 `SKILL.md` + 宿主无关 Node.js 核心，无外部运行时依赖。
- 主智能体规划与验收；`openai-codex/gpt-5.6-sol` 分别承担实现、独立测试和修复，遵循 ReAct / PDCA。

## 当前能力

- **首次配置确认**：调度与模型默认候选可替换；提案、确认、撤销、版本/宿主保护及审计。
- **每项目建档**：显式 `--project ROOT`，主库 `.pm/project.sqlite`；无全局多项目库，运行配置可共库。
- **需求与来源**：保存原话，区分用户确认、工具观察与建议；逐项返回待澄清问题。
- **分类计划树**：父子关系、状态、来源、验收条件、证据；拒绝环、缺引用和不满足条件的完成操作。
- **事务与上下文**：批次原子写入、并发版本保护、审计、简报与局部树查询。
- **工作量与进度**：1/2/3/5/8点候选、用户确认/撤销、范围失效；叶子加权、done计入、取消排除，缺权重/空范围/冲突时不给误导性百分比。

**尚未实现：依赖图/负责人/工期字段、专门的问题风险流程、HTML、产品级模型调度和跨宿主自动压缩。** 状态数量不是百分比；具体任务估计须用户确认。配置确认不等于模型可用或宿主能力已生效。

## 快速验证

无需 `npm install`。要求 Node.js >=22.13.0；Linux x64下 **22.13.0与26.13.1均通过107/107**，含中文/空格副本。其它版本/系统仍需核验，详见[T-004验收](docs/reports/004-node-compatibility.md)。

```sh
npm test
node src/project-cli.js --help
node src/cli.js --help
```

在已存在、尚未建档的项目目录创建项目（替换实际路径和说明）：

```sh
node src/project-cli.js init --project /path/to/project --name '项目名称' --objective '项目目标'
node src/project-cli.js brief --project /path/to/project
node src/project-cli.js next --project /path/to/project
node src/project-cli.js progress --project /path/to/project
```

也可用本项目的开发基线创建可重建演示，**不要先 init，也不要指向已有项目**：

```sh
node scripts/seed-project.js --project /path/to/empty-project
node src/project-cli.js tree --project /path/to/empty-project
```

示例保存 6 条来源输入、20 条事实、13 个节点、3 个澄清问题；Q-001/Q-002 已回答，Q-003 待确认。它是初始开发快照，实际验收进展另用新批次追加，不伪造种子中的完成状态。

运行配置放入同一个项目数据库，初始保持 pending，只有用户明确同意后才能确认：

```sh
node src/cli.js propose --db /path/to/project/.pm/project.sqlite --config config/runtime.example.json
node src/cli.js show --db /path/to/project/.pm/project.sqlite
```

## 文档与验收

- [需求基线](docs/requirements.md)：原始输入、已确认决定、待确认问题。
- [项目数据与 CLI](docs/project-database.md)：来源、澄清、原子变更、状态门禁与简报。
- [工作量确认与进度](docs/workload.md)：候选生命周期、诊断结果与合成演示。
- [首次配置与兼容边界](docs/runtime-onboarding.md)。
- [T-001 验收](docs/reports/001-runtime-onboarding.md)：首次配置确认。
- [T-002 验收](docs/reports/002-project-database.md)：每项目数据库与计划树，历史基线 **62/62**。
- [T-003 验收](docs/reports/003-weighted-progress.md)：加权进度，主智能体复跑 **97/97**，含独立工作量验收21项。
- [T-004 验收](docs/reports/004-node-compatibility.md)：最低Node版本与CLI输出边界，双版本 **107/107**；保留91/97失败及测试时序补强历史。

pi 可用 `pi --skill /绝对路径/pm-skill/SKILL.md` 加载；其他工具按自己的技能安装规范加载完整目录。通用协议可移植，不等于所有智能体工具都已完成端到端适配。

## 当前路线

```text
pm-skill
├── 需求治理
│   ├── 跨工具兼容、首次确认调度/模型 [已确认]
│   ├── 每项目独立 SQLite [已确认]
│   ├── Q-003～Q-009：工作量、完成/取消、叶子汇总原则 [已确认]
│   └── 具体任务权重 [须逐版确认；最新问题见数据库 next]
├── 确定性核心
│   ├── T-001：首次运行配置确认 [已验收]
│   ├── T-002：来源、事实、澄清、计划树与简报 [已验收]
│   ├── T-003：工作量确认与确定性加权进度 [已验收]
│   ├── T-004：Node22.13.0/26.13.1兼容与CLI输出 [Linux x64已验收]
│   ├── 任务依赖 [待实现]
│   └── 问题风险流程 [待实现]
├── 宿主集成
│   ├── 可移植技能入口与开发子任务包
│   └── 产品级调度、50%压缩与恢复适配 [待实现]
└── 自管理与演示
    ├── 可重建项目基线与独立验收
    └── 必要的 HTML [待实现]
```

## 数据与运行时边界

源代码、静态文档及可重建示例进入 Git；真实数据库、会话、凭据和生成报告默认留在 `.pm/`。其他目标项目须自行确认 `.pm/` 已被 Git 忽略，CLI 不替它们修改忽略规则。在线备份/同步方案尚待确认，不能直接复制活跃 WAL 数据库并声称备份完整。

本仓库 `.pi/settings.json` 为已核验的 astra/sol 窗口配置了 50% 阈值。已有会话需 reload/重启加载，不能把写入文件当成热加载成功。2026-11-29T14:20Z的开发会话检查已观察到8次真实压缩，最近一次记录的tokensBefore为140636；这不构成所有会话严格在50%自动触发的证明，其他模型与宿主仍需核验。
