# T023 / C1 核心旅程负向边界验收

## 结论与版本

**主控通过C1的限定验收。** 实现与独立测试分别使用新的`openai-codex/gpt-5.6-sol`上下文；二者正常终态、`agent_settled.aborted=false`、进程exit=0，工具起止对应，无提供方重试。主控审查候选与执行证据，并在六个全新干净副本中复跑通过；全文阅读声明的限制见下文。

- 执行契约：`docs/tasks/023-journey-boundaries.md`；当前任务状态从本项目SQLite读取。
- 被测包：固定`dist/pm-skill-8b47fe6/pm-skill`，源提交`8b47fe621ba18d36e3f253bf504157db1e636a43`。执行前后51个包文件与固定Git对象/哈希一致。
- 干净测试基准：`0ab90f6350d748ce86a09fa10db415711ecf63f3`的package与原旅程；没有执行开发树候选源码。
- 本次只新增测试、补充测试用法；不修改产品、旧测试、npm入口、真实runtime/工作量或宿主功能，不重打固定包，不提交/推送/发布。

## 实际测试结果

以下每格是**一次独立文件调用**，不把父测试、不同运行重复累加为新场景。

| 执行方 / 精确Node | 补充边界 | 独立边界 | 原旅程 |
| --- | --- | --- | --- |
| 实现者 / 22.13.0、26.13.1分别 | 各7/7 | 尚未创建，not_run | 各12/12 |
| 独立测试者 / 22.13.0、26.13.1分别 | 各7/7 | 各7/7 | 各12/12 |
| 主控新副本 / 22.13.0、26.13.1分别 | 各7/7 | 各7/7 | 各12/12 |

补充与独立文件各为1父项+6顺序子项；原旅程为1父项+11顺序子项。最终运行均零fail/cancel/skip/todo。仅Linux x64这两个精确版本，不外推所有Node/平台。

每个补充文件运行记录362条内部命令：342成功、9预期CLI拒绝、11配置拒绝。独立文件为310条：287成功、9预期CLI拒绝、14配置拒绝。原旅程仍为77条：63成功、14预期拒绝。命令数不是独立需求数。

## 改进前后对比

| 改进点 | 改进前（T019保留缺口） | 改进后 | 证据/限制 |
| --- | --- | --- | --- |
| 启动/完成门禁 | 未隔离缺acceptance、未答问题下done | 分别拒绝，并提供合法验收/合成答复的正向对照 | 两个补充文件均独立CLI断言；仅合成批准 |
| 事实来源与字段 | 错误来源方向及部分字段未逐项断言 | confirmed←observation、observed←user拒绝，完整事实和来源字段比较 | 短文本、brief未截断；代码不认证真实用户身份 |
| 未确认点数及诊断 | 只查workload，未直接查progress | missing_weights的三个完整总量为null，ready/empty/取消排除/scope_conflict完整对象比较 | 不用known部分推算总体比例 |
| 失败原子性/审计 | 部分检查只比较数量 | 完整info/tree/brief/next/workload/progress/history及changes前后相等；中途失败、stale均保留红操作回执 | 夹具在单页限额内；不是直接SQL或物理文件不变性声明 |
| 配置拒绝 | 缺少动态负向调用 | 原旅程文件动态执行11/14种反例，记录非零退出与合成哨兵检查 | 相等/反向重叠会优先命中既存root；不是所有路径攻击/竞态验收 |

截图：不适用，本次没有视觉界面改动。

## 最终文件

| 文件 | UTF-8字节 | SHA256 |
| --- | ---: | --- |
| `test/skill-journey-boundaries.test.js` | 32685 | `456ce1b9252bd57ffed659d92008cd86a5226a10e0f624e4ff947a9385199158` |
| `test/skill-journey-boundaries-acceptance.test.js` | 30623 | `01265cc7bfcf23326fc020ebf2cfec701d4eae61cc851cb6d3a3de9fff1f5165` |
| `docs/testing.md`（C1时点） | 4896 | `72ff7b598e7f73734550d6637d76ae45d174dd2eebc0ac1e6a75a67e7624a23f` |

原旅程保持SHA256 `511df1cc5d781824a98add21d15b7b90ea74f4f84e4e440f8f718d4318d34536`。本报告是该时点证据，不自动覆盖后续文档增量。

## 证据与保留问题

本地证据根为`.pm/reports/c1-boundaries-20261204/`，不上传原始数据库、会话或日志：

- `implementer/REPORT.md`、`RESULT.json`与两次attempt；`tester/DESIGNED.md`、`REPORT.md`、`RESULT.json`及outer/nested索引。
- `main/IMPLEMENTER-GATE.json`、`TESTER-GATE.json`核对实际模型、终态、文件范围与独立设计先于候选读取；原有107个公开文件及固定包保持不变。
- `main/runs/node{22,26}-{boundaries,independent,original}/`保留各次`SOURCES.json`、`COMMANDS.json`、`RESULT.json`与原始流。每次副本只有四个明确文件，未出现默认项目文件。
- `main/FINAL-CHECK.json`代码核对独立测试与主控的24个索引、6040份流记录、2996份内部回执及最终哈希。实现者最终流另由`IMPLEMENTER-RECEIPTS-CHECKED.json`核对。

不抹去以下过程错误或限制：

1. 实现者首版嵌套`node --test`受Node递归测试上下文影响而skip/exit=0。旧文件和红结果已保存，改为直接执行原ESM文件的顶层配置门禁；正常原旅程回归仍用`node --test`。
2. 独立测试私有runner首轮缺少新root父目录，启动即失败、未调用产品CLI；保留runner与回执后仅修正夹具，以新根重跑。
3. 实现者两个聚合bash调用设置timeout=500，**不符合**120秒上限；内部测试为120000ms，实际均在120秒内结束。该偏差未隐去；独立与主控随后使用合规上限重新验证，不复用已结束worker。实现者测试回执的measuredVersion为null，实际版本以同一绝对binary的前置版本回执关联；主控回执逐条填写。
4. 主控首个终态检查器误要求不存在的`agent_settled.reason`，核对pi 1.8.0文档后改查`aborted=false`并保留`GATE-CORRECTION.json`；不是worker失败/重试。另有失败的精确文本匹配和错误回执路径读取，均保留在本地事件中。
5. 独立配置探测对每个夹具目录做内存快照比较，未逐项持久化更广cwd/bundle快照。实现套件保存较广快照，主控另核对完整干净副本/固定包清单；不把独立套件单独外推为所有路径零副作用证明。
6. `root==bundle/cwd`及bundle位于root内的配置会先命中“root已存在”；仅fresh root位于bundle内独立命中重叠分支。T019原始报告及其限制不被改写。

7. 提交前复核发现，后续恢复记录`main/POST-RESTORE-SOURCE-REVIEW.json`中的“完整未截断”表述与可见截断提示不符，不能据此证明全文阅读。本次交付保留原记录，以已验收测试哈希、独立与主控运行证据作限定核对，不把恢复摘要、读取范围或哈希当作全文语义审查证明。此前报告原字节另存本地，不改写历史验收观察。

本报告记录验收阶段；用户随后另行授权提交推送，不追认为验收时已经交付。

C1通过不等于整技能、runtime链路、宿主加载/调度、70%/5次压缩、发布或其它候选验收。C3与H1按各自契约另行执行。
