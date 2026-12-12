# 平台认证

| 总则 | 规则 |
| --- | --- |
| 仅Git任务 | SSH或HTTPS传输已可用时，不要求平台API Token |
| 新API登录 | 默认由用户为精确实例和任务创建限域PAT |
| 现有登录 | 可用时复用；用户未要求时不替换 |
| Token处理 | 不在聊天索取、不回显、不放命令参数或仓库文件、不跨主机复制 |
| 输入方式 | 优先本地交互输入或凭据存储 |
| 检查 | 核实选定host和account，不显示Token |
| 授权边界 | 凭据和scope不等于某项操作的用户授权 |

## 新Token或权限变化

| 步骤 | 要求 |
| --- | --- |
| 展示目标 | 精确实例、目标仓库或资源限制、任务 |
| 权限清单 | 每项标为当前必需，或某个后续动作可选 |
| 过宽scope | 明确披露超出任务的范围 |
| 用户选择 | 登录或配置前，让用户选择scope或取消 |
| 读写分离 | 读权限同意不等于写scope同意 |
| 权限不足 | 说明最小候选变化，再次询问；不自动扩大 |

| 平台 | 只读scope | Issue到PR/MR写入，须另行同意 |
| --- | --- | --- |
| GitHub `gh` | 细粒度Token限选定仓库；Metadata读、Issues读、PR读、按需Actions读 | 开PR需PR写；改Issue需Issues写；HTTPS push需Contents写；SSH push不需要 |
| GitHub补充 | 仅端点要求时增加Checks或Commit statuses读 | HTTPS改工作流时按需Workflows写；Actions变更仅在获准时需Actions写 |
| GitHub限制 | Fork跨仓库和组织审批可能限制细粒度Token；停止说明，不默认classic Token | — |
| Gitea `tea` | 实例支持时用`read:repository`；需要时用`read:issue`；私有仓库允许私有资源 | PR创建按支持情况用`write:repository`；Issue变更才用`write:issue` |
| Gitea补充 | 在实际实例核实CI端点scope后才扩大 | Git push另需已核实源仓库写权限；此流程绝不请求`admin` |
| GitLab `glab`预览 | 只读API用`read_api`；`read_repository`不能替代它 | PAT开MR通常需更宽的`api`；同意前解释，优先兼容的限域项目Token |
| GitLab补充 | — | `write_repository`只覆盖HTTPS Git push，不覆盖开MR；SSH使用独立Git凭据 |

## 创建与配置

| 平台 | 位置 |
| --- | --- |
| GitHub | `Settings → Developer settings → Personal access tokens → Fine-grained tokens` |
| Gitea | `Settings → Applications` |
| GitLab | `Edit profile → Access tokens`；不同版本标签可能不同 |

| 规则 | 要求 |
| --- | --- |
| 生命周期 | 设置到期时间，并选择可用的最窄资源范围 |
| CLI限制 | 合适Token被CLI拒绝时报告限制，不自动请求更宽scope |
| Gitea登录 | `tea login add`可交互接收Token；默认不启用其Git凭据助手 |
