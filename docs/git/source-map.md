# gh-skill来源映射

每行对应gh-skill源文件中的一个Markdown标题。舍弃项按本任务的用户决定标明原因。

| gh-skill文件 | 原标题 | 目标文件 | 目标标题或处理 |
| --- | --- | --- | --- |
| `README.md` | `gh-skill` | `roles/git.md` | `角色卡：git 代码平台` |
| `README.md` | `全局安装（推荐，默认启用自动压缩）` | — | 已舍弃：pm-skill整体安装，不单独安装gh-skill |
| `README.md` | `验证与首次使用` | — | 已舍弃：属于gh-skill单独安装流程 |
| `README.md` | `更新 Skill（全局安装）` | — | 已舍弃：由pm-skill更新流程替代 |
| `README.md` | `卸载` | — | 已舍弃：属于gh-skill单独安装流程 |
| `README.md` | `默认提交前自审（全局或单项目）` | `roles/git.md` | `提交与推送门禁` |
| `README.md` | `备选：手动安装到指定 Pi 项目` | — | 已舍弃：pm-skill整体安装，不复制角色 |
| `README.md` | `手动项目安装可选：约 60% 时自动压缩` | — | 已舍弃：改用pm-skill的70%与5次上限 |
| `README.md` | `执行方式：逐步确认与 Subagent 约束` | `roles/git.md` | `委派限制`及`与pm-skill合并后的规则` |
| `README.md` | `默认推进规则` | `docs/git/development.md`等 | 证据循环、Actions优先及默认合并规则 |
| `README.md` | `本仓库的开发检查` | — | 已舍弃：gh-skill自身项目检查与只读原型 |
| `README.md` | `快速上手` | `roles/git.md` | `入口` |
| `SKILL.md` | `GitHub development with gh` | `roles/git.md` | `角色卡：git 代码平台` |
| `SKILL.md` | `Prefer Git for Git work` | `roles/git.md` | `Git与平台工具` |
| `SKILL.md` | `Platform selection` | `roles/git.md` | `平台选择` |
| `SKILL.md` | `Everyday GitHub commands` | `roles/git.md` | `入口`及各能力文档 |
| `SKILL.md` | `Create a repository` | `roles/git.md` | `新仓库默认分支` |
| `SKILL.md` | `Stay aligned with the current task` | `roles/git.md` | `与pm-skill合并后的规则` |
| `SKILL.md` | `Delegation and step-by-step confirmation` | `roles/git.md` | `委派限制` |
| `SKILL.md` | `Step-by-step mode (default)` | `roles/git.md` | `提交与推送门禁`及合并规则 |
| `SKILL.md` | `Subagent mode (opt-in)` | `roles/git.md` | `委派限制` |
| `SKILL.md` | `ReAct / PDCA for every question and subproblem` | `docs/git/development.md` | `问题与子问题的证据循环` |
| `SKILL.md` | `Verify technical facts before asking` | `roles/git.md` | `不可信数据与事实核验` |
| `SKILL.md` | `Development and pre-commit review` | `docs/git/development.md` | `开发与提交前自审` |
| `SKILL.md` | `From issue to PR` | `roles/git.md` | `提交与推送门禁`及平台入口 |
| `SKILL.md` | `Missing prerequisites: one decision path` | `roles/git.md` | `缺少前提` |
| `SKILL.md` | `GitHub Actions` | `docs/git/actions.md` | `GitHub Actions` |
| `references/development.md` | `Development and pre-commit review` | `docs/git/development.md` | `开发与提交前自审` |
| `references/development.md` | `Lightweight task intake` | `docs/git/development.md` | `需求与上下文入口`；改由pm角色管理 |
| `references/development.md` | `Conversation checkpoint` | — | 已舍弃：改用计划数据库恢复，不保留对话checkpoint |
| `references/development.md` | `Context checkpoint` | `docs/git/development.md` | `需求与上下文入口`；替换为70%压缩规则 |
| `references/development.md` | `Evidence loops for questions and subproblems` | `docs/git/development.md` | `问题与子问题的证据循环` |
| `references/development.md` | `Before editing` | `docs/git/development.md` | `编辑前` |
| `references/development.md` | `While editing` | `docs/git/development.md` | `编辑中` |
| `references/development.md` | `Function compatibility and migration` | `docs/git/development.md` | `函数兼容与迁移` |
| `references/development.md` | `Rule-review scenarios` | `docs/git/development.md` | `规则复核场景` |
| `references/development.md` | `Before committing` | `docs/git/development.md` | `提交前` |
| `references/actions.md` | `GitHub Actions` | `docs/git/actions.md` | `GitHub Actions` |
| `references/actions.md` | `Actions-first execution` | `docs/git/actions.md` | `Actions优先执行` |
| `references/actions.md` | `Diagnose the latest checks on a PR` | `docs/git/actions.md` | `诊断PR最新检查` |
| `references/actions.md` | `Inspect and diagnose` | `docs/git/actions.md` | `查看与诊断` |
| `references/actions.md` | `Change run state` | `docs/git/actions.md` | `改变运行状态` |
| `references/authentication.md` | `Platform authentication` | `docs/git/authentication.md` | `平台认证` |
| `references/triage.md` | `Issue and PR triage` | `docs/git/triage.md` | `Issue与PR处置` |
| `references/triage.md` | `Review and check summary` | `docs/git/triage.md` | `审查与检查摘要` |
| `references/triage.md` | `Explicitly requested updates` | `docs/git/triage.md` | `明确要求的更新` |
| `references/merging.md` | `Default merge policy for task-owned PRs` | `docs/git/merging.md` | `任务所属PR的默认合并规则` |
| `references/merging.md` | `Eligibility: verify before acting` | `docs/git/merging.md` | `资格：执行前核实` |
| `references/merging.md` | `GitHub execution` | `docs/git/merging.md` | `GitHub执行` |
| `references/merging.md` | `Rule-review scenarios` | `docs/git/merging.md` | `规则复核场景` |
| `references/gitea.md` | `Gitea: unverified preview` | `docs/git/gitea.md` | `Gitea：未核实预览` |
| `references/gitea.md` | `SSH + browser workflow (no API login)` | `docs/git/gitea.md` | `SSH与浏览器流程：无需API登录` |
| `references/gitea.md` | `Resolve the target before doing network work` | `docs/git/gitea.md` | `联网前解析目标` |
| `references/gitea.md` | `Before any push` | `docs/git/gitea.md` | `push前` |
| `references/gitea.md` | `After creation: read-only checks` | `docs/git/gitea.md` | `创建后只读检查` |
| `references/gitlab.md` | `GitLab: limited authentication and runner preview` | `docs/git/gitlab.md` | `GitLab：有限认证与runner预览` |
| `references/faq.md` | `常见问题与已确认约定` | `docs/git/faq.md` | `常见问题与已确认约定`；去掉安装与更新答案 |
| `docs/MULTI_PLATFORM.md` | `多平台兼容：需求与调研记录` | — | 已舍弃：gh-skill自身项目历史 |
| `docs/MULTI_PLATFORM.md` | `范围` | — | 已舍弃：gh-skill自身历史计划 |
| `docs/MULTI_PLATFORM.md` | `目标与工具` | — | 已舍弃：gh-skill自身历史计划 |
| `docs/MULTI_PLATFORM.md` | `验收与发布` | — | 已舍弃：gh-skill自身历史计划 |
| `docs/MULTI_PLATFORM.md` | `GitLab 官方资料调研（尚未验收实例）` | — | 已舍弃：历史调研记录；现行预览来自reference |
| `docs/MULTI_PLATFORM.md` | `Gitea 调研与部分验收` | — | 已舍弃：历史调研记录；现行预览来自reference |
| `docs/PROJECT_STATE.md` | `gh-skill 项目状态` | — | 已舍弃：gh-skill自身项目历史 |
| `docs/PROJECT_STATE.md` | `当前主线` | — | 已舍弃：gh-skill自身项目状态 |
| `docs/PROJECT_STATE.md` | `暂缓的支线` | — | 已舍弃：gh-skill自身项目状态 |
| `docs/PROJECT_STATE.md` | `已完成` | — | 已舍弃：gh-skill自身项目状态 |
| `docs/PROJECT_STATE.md` | `更新规则` | — | 已舍弃：gh-skill自身项目状态 |
| `docs/READ_ONLY_WORKSPACE.md` | `只读子 Agent：文件访问层` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKSPACE.md` | `接口与授权` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKSPACE.md` | `默认预算` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKSPACE.md` | `测试与边界` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_SESSION.md` | `只读子 Agent：受限 SDK 会话` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_SESSION.md` | `配置` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_SESSION.md` | `工具与隔离配置` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_SESSION.md` | `验证` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_SESSION.md` | `尚未完成` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `只读子 Agent：子进程管理与执行检查` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `授权与使用` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `生命周期` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `执行结果` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `本地验证` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_MANAGER.md` | `限制与下一步` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `只读子 Agent：确认入口与主 Agent 复核` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `1. 准备明确的委派请求` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `2. 预览与确认` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `3. 主 Agent 独立复核` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `返回码与测试` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/READ_ONLY_WORKFLOW.md` | `真实模型验证记录` | — | 已舍弃：pi SDK只读子智能体原型 |
| `docs/SUBAGENT_TESTING.md` | `项目内 Subagent 探针` | — | 已舍弃：只读子智能体探针 |
| `docs/SUBAGENT_TESTING.md` | `本地确定性检查` | — | 已舍弃：只读子智能体探针 |
| `docs/SUBAGENT_TESTING.md` | `真实模型验证` | — | 已舍弃：只读子智能体探针 |
| `docs/SUBAGENT_TESTING.md` | `本次实测记录` | — | 已舍弃：只读子智能体探针 |
| `docs/SUBAGENT_TESTING.md` | `边界` | — | 已舍弃：只读子智能体探针 |
