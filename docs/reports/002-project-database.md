# T-002 验收：每项目 SQLite、需求来源与计划树

## 结论

**本增量通过主智能体验收，完整测试 62/62。** 不代表完整项目管理技能已经完成；Q-003 进度算法仍待用户确认，不输出完成百分比。

用户 U-004“每个”确认每项目独立 SQLite。当前 `.pm/project.sqlite` 路径、字段和状态是工程约定，不冒充用户逐字指定的技术设计。

## Plan

- 需求：R-002、R-004、R-006、R-007、R-009、R-012、R-013、R-015。
- 主智能体预先写 [公共接口与验收契约](../tasks/002-project-database.md)，分清已确认决定和未决进度口径。
- 宿主无关 JavaScript / SQLite；只处理数据与确定性规则，不调用模型、实现调度或制造压缩成功。
- 实现与 test-first 黑盒验收分别交给隔离的 `openai-codex/gpt-5.6-sol` 上下文；文件写入范围互不重叠。

## Do

- `src/project-validation.js`：严格白名单、来源/节点操作形状、规范化、脱离输入引用的 JSON 数据。
- `src/project-store.js`：每项目建档、原始输入、分级事实、澄清队列、计划树、状态门禁、审计与读取。
- `src/project-cli.js`：显式项目根、先校验后写、严格 JSON CLI；普通查询不建库。
- `scripts/seed-project.js` 与 `examples/pm-skill-project.json`：可重建的自管理基线；拒绝覆盖已有项目。
- 核心只使用 Node 内置模块，不 import pi SDK；保留 T-001 API、CLI 与独立表前缀。

## Check → Act：保留真实缺陷历史

### 首轮

实现者自测 11/11；独立测试实际有 17 组，最早的 test-first 报告误写 16，复核时已纠正。独立测试员先完成测试文件，当时实现尚未完成，明确报告“待复跑”，没有虚报通过。

实现完成后，主智能体运行独立验收，16/17。失败是测试侧误断言 TEST-001：一边要求 `counts.nodesByState.in_progress`，一边用 `/progress|percentage/i` 禁止整个 JSON 含 progress。

主智能体另外用临时数据库复现两处产品缺陷：

| 编号 | 实测现象 | 修复与回归 |
| --- | --- | --- |
| DB-001 | `changes: new Array(1)` 被接受；返回 applied=1 并增加 revision，实际无操作，审计为 `[null]` | changes/questionIds 只接受稠密数据数组；拒绝空槽、额外自有属性、Symbol、访问器和自有 map；无 getter 执行、无写入/审计副作用 |
| DB-002 | brief 先读 revision=1，期间另一个连接提交后又读到 inputs=1；混用了两个版本 | brief/tree 的全部查询在同一短读取事务中；WAL 双连接确定性测试验证快照一致及异常释放 |
| TEST-001 | 合法状态名被错误识别成派生百分比 | 独立复核者检查响应字段结构；保留五状态计数，允许用户原文包含 progress / 75%，仍拒绝额外算法进度字段 |

再次启动隔离 sol 修复实现，以及另一隔离 sol 复核独立测试。修复者未修改独立验收文件；测试员未修改实现。测试侧曾再次误排除 in_progress，保留失败记录后纠正，未通过扭曲产品接口绕过断言。

## 主智能体最终实测

环境：Linux，Node.js 26.13.1。以下结果由主智能体实际复跑，不只引用子智能体自报。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 62/62：T-001 30 项，项目实现测试 13 项，项目独立验收 19 项 |
| `node --test --test-reporter=tap` | 62/62，0 fail |
| 复制到含空格、中文的目录后执行全部测试 | 62/62，0 fail |
| `node --check` 所有 src/scripts/test JavaScript | 通过 |
| 两项目物理隔离、根目录别名、离线复制迁移 | 通过 |
| `.pm` / 数据库符号链接、数据库硬链接、悬空链接 | 拒绝，未写错目标 |
| 普通查询/帮助/无效候选不隐式建业务库 | 通过 |
| user / observation 来源、原文保真、澄清顺序与回答门禁 | 通过 |
| 树重排、环、缺引用、验收/证据/未决问题/后代状态门禁 | 通过 |
| 5 个独立进程争用同一 expectedRevision | 恰好 1 次提交、4 个 STALE_REVISION，无丢失更新 |
| 审计插入故障注入 | 状态、revision 与审计全部回滚 |
| WAL 下 brief/tree 的多查询快照 | 一致；读取异常后可继续使用连接 |
| runtime 与其他表共库、未来 schema 保护 | 无损保留，不降级 |
| pi 技能加载器解析更新后的 SKILL.md | 发现 pm-skill，0 diagnostics |
| 本轮四次 sol 调用完成事件 | 均 exit=0、model=gpt-5.6-sol、stopReason=stop、agent_settled 未中止 |

本地原始证据位于 `.pm/reports/project-final.tap`、`project-space-path.tap`、`project-verification.json` 及 `.pm/reviews/`、`.pm/runs/`；不提交真实数据库、原始会话或模型日志。另做过 3000 层计划树创建、读取与 JSON 序列化探针，本机通过；这不是无限深度或大规模负载保证。

## 自管理实证

实际主库：`/home/doumiao2/pm-skill/.pm/project.sqlite`，只留本地。

初始化后的项目 revision=2：6 条来源输入、20 条事实、13 个节点，Q-001/Q-002 已回答，Q-003 待答。主智能体逐条比对种子中的 input 原文与数据库，全部一致。运行配置在同库创建独立 revision=1 的 pending 候选；确认门禁返回 NOT_CONFIRMED，没有替用户确认。

种子快照中 T-002 保留 in_progress；验收结果通过新批次追加，不篡改原始示例来假装过去已完成。

追加验收批次后项目 revision=3：7 条输入、22 条事实、18 个节点。T-002 及 3 个缺陷子节点均 done，补充 Node 低版本和宿主适配 2 个风险节点；进度工作 P-022 仍 blocked，next 仍只返回 Q-003。运行配置保持 pending/revision=1。主智能体已再次查询并断言上述结果，数据审计没有替代用户做未确认决定。

## 压缩观察

开发中主会话用量曾达到约 50.8%，但原进程未热加载新设置；主智能体明确暂停，保存检查点并请用户 reload/compact。续接时检测到真实 compaction 记录，最近模型报告用量约 5 万 tokens。

这证明压缩实际发生，**不证明由 50% 自动阈值触发**。本仓库仅为已知 astra/sol 窗口配置并单独核验过原生阈值；当前产品没有跨宿主自动压缩适配器。

## 剩余边界

1. 进度百分比、依赖图、负责人/工期、问题风险专门流程、HTML、自动调度与跨宿主压缩尚未实现。
2. Node 22.13 是声明下限，尚未实测；SQLite ExperimentalWarning 对低版本 stderr JSON 消费的影响仍需版本矩阵验证。
3. 未在其他智能体工具里做真实端到端验证；路径/来源保护是误用防护，不是身份认证或 OS 沙箱。
4. seed 的 init/apply 是两个事务；不是原子恢复/迁移工具。历史记录可追踪，但未实现重放、撤销、在线备份或同步。
5. 简报可截断且不是固定 token 预算；局部树实现仍会读取节点集合，未做大数据量性能验收。
