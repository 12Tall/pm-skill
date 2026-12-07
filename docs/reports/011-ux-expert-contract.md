# T011：UX使用前确认与按需引入设计

> **后续（2026-12-08）：** 数据协议后来已在[T048](../tasks/048-expert-use-finish.md)（提交 `56ca23a`）验收通过；UX 角色仍未安装或调用。

## 交付与限定结论

形成[版本化设计草案](../designs/011-ux-expert-contract.md)，按原T011任务计划推进T010的UX-CONTRACT文档部分；原计划现归档为本机输入`O-TASKDOC-011-21ED5DB9CE57`（[查询说明](../../README.md#本项目自管理)）。**角色仍未安装、未实现、未调用；本轮不是产品或独立验收。** 精确函数/schema、纯JS实现、模块加载器和宿主接线仍未完成。

设计区分：
- 默认候选策略、当前用户指定/确认、调用/资源许可、基础runtime与未来专家profile确认。
- 纯数据一致性声明、真实来源/能力/内容核验、一次派工和运行终态证据。
- UX建议、独立QA功能/安全验证、PM业务验收与Git交付。

U035条件保持不变：sol仅可推荐；用到专家时仍须用户先指定或确认；已有明确覆盖本请求的真实确认可引用，不重复询问默认候选。渐进式加载细化为轻量元数据→按需建议→确认后最小内容→有证据再扩展；具体实现方式是工程建议，不是已启用能力。

## 文档工作与核对口径

1. 先保存68个非忽略文件基线、65个保护文件、11份选定历史记录与三份旧文档快照。
2. 定义UseRequest/UseDecision/Preflight/Result责任、请求版本绑定、指定/确认两条路径、拒绝/变更/撤销/失败边界、12个逻辑模块ID及按需选择规则。
3. 保持旧T001运行配置、T009角色枚举/六API及HP001部分候选不变；独立新契约族不是旧schema的暗中扩展。
4. 定义22项UX-C01–UX-C22未来场景，**全部not_run**；源E01–E12也未执行。主控文字覆盖核对不等于场景通过。
5. 核对限定文档链接/空白、负对照、归档hash、允许的文件变化、历史hash与HEAD/index；实际计数和命令记录以本地CHECK/RESULT为准。没有产品测试，旧61/152/HTML8成绩不转用。

本轮只新增本报告/任务/设计三份非忽略文档，修改requirements/角色/T010三份既有文档，另写T011 checkpoint和本地证据。原文及temp清理结果保留；不重新建立或清理temp。范围审计只是协作/完整性核对，不是OS沙箱或全部忽略历史的全面审计。

## 输入来源纠错（已保留）

本段续接只提供压缩摘要：U036被引述为状态查询，U037被引述为继续未完成工作。初始计划曾误标为直接可核验用户原话；在产品/模型动作发生前发现，并保存原计划、任务、设计草稿，记录`T011-INPUT-PROVENANCE-001`。

当前记录使用`rawText:null`、`source:compacted_turn_context_summary`、`verbatimUserInputAvailable:false`，转述文字另置summaryReportedText；不追读私有会话重建。它们仅承接有边界的文档规划，不成为worker/专家调用、模型/权限或重试批准。U035已有历史原话和附条件决定未改动。

## 本地证据

`.pm/reports/ux-expert-contract-main/`保留：
- BEFORE.json、before-1/2/3.md、INPUTS-AND-PLAN.json。
- before-provenance-correction-1.json、-2.md、-3.md及input-provenance-correction.json。
- REVIEW.json（主控文字审查）、SCENARIOS.json（22项未运行规格）。
- check.mjs、CHECK-STARTED.json、CHECK.json、RESULT.json、EVIDENCE-MANIFEST.json。

检查使用新的一次性脚本，不重跑旧U034/U035或HP001/台账finalizer。语法/链接/覆盖标记/哈希核对不能证明模型会按文档执行，主控审查不冒称独立sol审查。历史revision41/runtime1 pending只被引用，没有刷新、分配数据库ID或同步。

## 未完成与下一安全步骤

- T005与HP001原阻塞保持；没有新修复、复核或主控产品矩阵。
- UX专家未启用：新配置/profile、真实模型能力、按需加载和运行去重均待实施/验证。
- 下一候选是纯JS数据校验/使用前确认门禁及两个独立开发上下文的限定实现/测试。需先取得该阶段许可，冻结严格接口、文件/命令、预算与失败上报；仅合成数据、不调用UX业务模型、不接入宿主或SQLite。
- 任何将来UX实际使用仍须用户指定或确认实际模型，并满足对应任务/权限/runtime门禁；本报告不会预选试点或允许自动扩展。
