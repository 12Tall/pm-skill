# T-001 验收记录：跨宿主首次配置确认

## 结论

**该增量通过；不代表完整项目管理技能完成。**

用户已确认跨工具兼容，调度方式和模型沿用当前环境作为默认候选，并由技能最终用户首次加载时确认（R-013、R-014）。核心使用 JavaScript 与原生 SQLite，不 import 宿主 SDK。

## PDCA 与 ReAct 证据

### Plan

- 接口、读写范围、模型、已知事实、待确认事项和验收条件在 [任务包](../tasks/001-runtime-onboarding.md) 中预先定义。
- Q-002 项目数据库边界未决定，因此本增量只使用调用者显式指定的初始化配置数据库，不固化业务库拓扑。
- 采用观察 → 行动 → 核对结果的循环；不要求或保存私有推理作为业务事实。

### Do

`openai-codex/gpt-5.6-sol` 在单独 pi 进程中实现：

- `src/runtime-config.js`：严格候选白名单、类型校验、规范化与脱离输入引用的 JSON 返回值。
- `src/store.js`：pending / confirmed / revoked、递增 revision、确认门禁、SQLite 事务与审计、schema 高版本保护。
- `src/cli.js`：严格 JSON CLI；参数和候选先校验、后打开数据库；不启动模型或子进程。
- `test/implementation.test.js`：实现者测试与回归测试。

主智能体维护 `SKILL.md`、需求、任务包、宿主能力边界和开发配置；没有将宿主默认值写死到业务逻辑中。

### Check

另起 **独立 sol 上下文** 编写 `test/acceptance.test.js`。首次运行：17 项验收中 16 通过、1 失败；完整测试 28/29。

独立验收发现 `RT-ACC-001`：无效候选在被拒绝前已创建数据库，违反“校验再写”。主智能体另外复现：继承属性伪命令导致 INTERNAL_ERROR；宿主 guard 会 trim 实际宿主输入而非精确匹配。

### Act

再次以独立 sol 上下文修复，不允许改动独立验收断言以掩盖问题：

- 候选与语义参数全部预校验，再打开 SQLite。
- 命令表只接受自有属性；`constructor` / `toString` / `__proto__` 正确拒绝。
- 实际宿主严格匹配，不自动 trim 放行。
- 帮助路径延迟加载 SQLite，测试使用完清理自己的临时目录。

主智能体额外加强测试基础设施：清理独立测试临时目录、为并发测试加超时及子进程回收、修复测试对含空格 / 中文路径的处理。没有移除或放宽原有验收断言。

## 最终实测

环境：Node.js 26.13.1，Linux。所有结果由主智能体复跑，不只引用子智能体自报。

| 检查 | 结果 |
| --- | --- |
| `npm test` / `node --test --test-reporter=tap` | 30/30 通过：实现测试 13，独立验收 17 |
| 复制到含空格、中文的目录再执行全部测试 | 30/30 通过 |
| 6 个独立 Node 进程同时 propose | 版本恰为 1..6，无更新丢失 |
| 审计插入故障注入 | 对应状态变更一起回滚 |
| 未知敏感字段 | 拒绝、不回显值、不创建数据库 |
| 本地演示库首次 propose | pending，revision=1，无伪造确认 |
| 演示库未确认时 check | 非零退出，`NOT_CONFIRMED` |
| pi 技能加载器解析 `SKILL.md` | 发现 pm-skill，0 diagnostics |
| pi 原生 `SettingsManager` / `shouldCompact` 边界 | astra/sol：135999 不触发，136000 触发 |
| 三次 sol 调用完成事件 | 模型均为 gpt-5.6-sol；exit=0、stopReason=stop、agent_settled 未中止 |

详细 JSONL、模型会话、数据库及 TAP 结果只在本地 `.pm/`，不提交仓库。保留首次失败记录，不能将测试历史重写成“一次通过”。

## 未完成范围与风险

1. 计划树、项目进度、问题风险、HTML、真正的调度器和跨宿主自动压缩尚未实现。
2. 本次验证的是通用 Node CLI / 数据协议；未在 Claude Code、Codex 等其他智能体工具中做实际端到端验证。
3. Node 22.13 仅作为声明下限，未实测；较低版本 `node:sqlite` 的 ExperimentalWarning 可能影响 stderr 的单行 JSON 消费，需后续矩阵验证。
4. 配置的 capability=supported 只是声明，不是能力验证结果；不据此宣称自动压缩已启用。
5. 当前 pi 设置只适用于已核验的 astra / sol 窗口。现有主会话要 `/reload` 或重启加载；本次没有制造大上下文触发真实压缩，也未证明其他宿主支持。
6. 确认记录是本地审计，不是身份认证或操作系统沙箱；当前 history 记录操作、revision 和证据，不提供完整历史配置快照重建。
7. Q-002 等待用户选择每项目独立 SQLite，或统一数据库管理多个项目。
