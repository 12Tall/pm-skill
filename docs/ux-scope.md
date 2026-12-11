# UX-SCOPE：UX 专家最小集成范围

> **后续（2026-12-08）：** 下文是范围确定时的记录。此后已实现[UX任务准备与结果检查](ux-task.md)，首个试点为计划HTML页面的只读审查（合成数据），据此的修改见[T-059][h-059-html-view-ux]。`PASS`仍只是建议；评分、自动化与用户研究仍未启用。

| 项 | 结论 |
| --- | --- |
| 文档性质 | 范围取舍与最小集成建议；不是运行时、API、角色注册或调用许可 |
| 依据 | `docs/sources/ux-expert-v2.1.0.md`、`docs/roles/ux-expert.md`、[011-ux-expert-contract.md][h-011-ux-expert-contract] |
| 决策词 | `adopt`=纳入最小文档合同；`adopt later`=保留到后续阶段；`suggestion only`=仅供项目另行批准；`not adopted`=本范围明确排除 |
| 重要限定 | 决策词不表示代码已实现、工作量已批准、测试已通过、模型已调用或发布已许可 |
| 来源文件 | 角色草案、T011设计与[来源原文](sources/ux-expert-v2.1.0.md)均在仓库中；行号对应SHA-256 `ca1e1f07a6205792…`的来源文件 |

## 集成关系图
```mermaid
flowchart LR
  PM[PM：需求/范围/授权/发布] --> UX[UX：分析/设计/UX建议]
  UX --> PM
  PM --> DEV[Developer：实现与开发测试]
  DEV --> QA[独立QA：运行验证与回归]
  QA --> PM
  UX -.专项规范/复测建议.-> QA
```

## 已确认事实
| ID | 事实 | 依据 |
| --- | --- | --- |
| F01 | 来源文件为v2.1.0、zh-CN，共375行、39个Markdown标题；本次只按数据读取 | 来源L1-L10及本次机械计数 |
| F02 | 角色说明标明尚未安装、调度、实现评分工具或运行UX验收 | `docs/roles/ux-expert.md` |
| F03 | 设计草案中的模块、请求对象与阶段均是建议，不是现有加载器/API | [011-ux-expert-contract.md][h-011-ux-expert-contract] |
| F04 | 默认候选模型仍须每次由用户指定或确认；引入方式为渐进式 | 角色说明第八节、设计草案第1/4节 |
| F05 | HTML demo已归入UX能力域，但不等于模型、数据、工具或实现授权 | 角色说明第九节 |

## 工程建议：来源需求逐项映射
| ID | 来源要求 | 源行 | 决策 | 原因 | 使用位置 |
| --- | --- | --- | --- | --- | --- |
| S01 | 技能身份、版本、语言与适用描述 | L1-L8 | adopt | 保留来源追踪，不注册运行角色 | 文档元数据/交接 |
| S02 | 单文件自足、附录可提取执行 | L8-L10 | not adopted | 最小方案按逻辑模块加载；附录只作数据 | 来源归档 |
| B01 | 任务成功、效率、可理解、控制、无障碍、可靠性优先 | L12-L13 | adopt | 作为UX核心目标 | `UX-CORE` |
| B02 | 尊重PM批准需求、平台惯例和工程约束；冲突走变更请求 | L12-L13 | adopt | 防止UX擅改需求 | PM↔UX交接 |
| B03 | 限定授权；禁真实设备控制/敏感数据测试；不得混淆模拟与实测 | L12-L13 | adopt | 安全与证据底线 | `UX-CORE`/`UX-EVIDENCE` |
| R00 | 读取可用输入、记录版本/范围/证据/假设；关键冲突或高风险先确认；选主/辅模式与深度 | L15-L20 | adopt | 最小路由合同 | PM输入/任务路由 |
| MOD01 | principles：通用原则、研究、信息架构 | L22-L23 | adopt | 按需拆为研究内容 | `UX-RESEARCH` |
| MOD02 | interaction：状态、操作、异常 | L24 | adopt | 交互任务必需 | `UX-INTERACTION` |
| MOD03 | design-system：UI、组件、令牌、文案 | L25 | adopt | 视觉/系统任务必需 | `UX-SYSTEM` |
| MOD04 | platforms：桌面/Web/移动/工业 | L26 | adopt | 每次只选目标平台 | `UX-PLATFORM-*` |
| MOD05 | accessibility：无障碍 | L27 | adopt | 保留适用底线 | `UX-A11Y` |
| MOD06 | evaluation中的证据与限制 | L28 | adopt | 每次必须区分证据 | `UX-EVIDENCE` |
| MOD07 | evaluation中的评分与门禁 | L28 | suggestion only | 尚未获批为项目策略 | 可选评估附件 |
| MOD08 | automation：浏览器/桌面工具与测试 | L29 | adopt later | 需任务级工具与环境授权 | `UX-AUTOMATION` |
| MOD09 | handoff：PM/开发/QA协作 | L30 | adopt | 最小集成的主接口 | 角色交接 |
| MOD10 | sources：来源与适用边界 | L31 | suggestion only | 仅在标准/合规问题时核验 | 来源说明 |
| TOOL01 | 新增脚本优先Node.js 22+、ESM、原生JS | L33-L34 | adopt | 符合本仓库工程约束 | 后续确定性代码 |
| TOOL02 | Playwright与axe-core用于Web自动化 | L33-L34 | adopt later | 依赖、浏览器与目标项目均需授权 | `UX-AUTOMATION` |
| TOOL03 | 复用目标项目工具/语言，不迁移业务代码 | L33-L34 | adopt | 降低侵入；本仓库代码仍只用JS | 实施任务边界 |
| TOOL04 | 提取并运行`score_gate.mjs` | L33-L34 | not adopted | 源码未审查，评分策略未批准 | 无 |
| P01 | 建任务清单并用需求ID追踪 | L36-L37 | adopt | 建立可追溯范围 | UX任务入口 |
| P02 | 检查IA、关键路径、平台、组件、状态并区分证据 | L38 | adopt | 防止把推断当实测 | UX分析 |
| P03 | 关键任务和可恢复性优先，保持原功能 | L39 | adopt | 最小有效变更 | 设计/审查 |
| P04 | 输出可实现的结构、控件、状态、事件、输入、恢复与无障碍规范 | L40 | adopt | 供开发直接实现 | UX→Developer |
| P05 | 问题记录含复现/期望/实际/影响/严重度/证据/修复/验收；不猜根因 | L41 | adopt | 缺陷可复测 | 审查报告 |
| P06 | 隔离环境和合成数据；覆盖异常/取消/重试/撤销/回归；未跑标`not_run` | L42 | adopt | 真实反映验证范围 | 测试计划 |
| P07 | 验收以证据和阻断优先；输出三方交接 | L43 | adopt | 分数不能替代证据 | 验收报告 |
| G01 | 不虚构访谈、人数、性能、截图、代码位置或工具结果 | L45-L46 | adopt | 证据诚信底线 | 全流程 |
| G02 | 不做无功能控件；原型占位和适用状态须明确 | L47 | adopt | 区分原型与产品 | 设计/原型 |
| G03 | 保持可发现、焦点、取消、撤销恢复和风险相称防误 | L48 | adopt | 核心交互质量 | 交互规范 |
| G04 | 操作习惯、文件/数据完整性优先；不牺牲无障碍/安全换视觉 | L49 | adopt | 防止纯美化破坏 | 设计评审 |
| G05 | UI改动做关联回归；工业仅授权仿真，真实上线由责任专家决定 | L50 | adopt | 明确UX权限上限 | QA/安全交接 |
| O01 | 默认中文，简单任务紧凑、复杂任务用模板 | L52-L53 | adopt | 与仓库表达约束一致 | 所有UX输出 |
| O02 | 输出`scope/mode/depth/assumptions/findings/design_changes/tests/gate/next_actions`及证据限制 | L52-L53 | adopt | 最小稳定交付外壳 | UX结果 |
| O03 | 机器可读JSON参考 | L52-L53 | suggestion only | 示例不是冻结schema | 后续协议设计 |
| O04 | 无子代理时自动在当前上下文执行同流程 | L52-L53 | not adopted | 可能绕过逐次模型确认与独立性 | 仅经用户明确同意可作“非独立分析” |
| O05 | 不得自动发布 | L52-L53 | adopt | 发布权留给PM/责任人 | 发布门禁 |
| RES01 | 任务先于页面，描述角色/触发/目标/前置/步骤/成败并识别频率与风险 | L57-L60 | adopt | 研究与设计共同基础 | `UX-RESEARCH` |
| RES02 | NN/g启发式用于审查而非认证 | L61 | adopt | 防止误称合规 | audit |
| RES03 | IA按用户概念分类，明确导航/返回/语义；研究法记录样本限制 | L62 | adopt | 复杂流程需要 | research/design |
| RES04 | 访谈/观察/日志记录来源、日期、样本、偏差；无研究只列假设 | L63 | adopt | 不虚构画像 | research |
| RES05 | 分组、操作层级与选择数量服务任务；效率目标基于真实基线 | L64 | adopt | 避免机械最少点击 | design/redesign |
| RES06 | 用户测试给任务而非操作指令，记录结果/时间/错误/求助/满意度，不由小样本推总体 | L65 | adopt later | 需真实研究授权与样本 | research/deep |
| M01 | `research`模式及最小交付 | L67-L70 | adopt | 需求/场景不清时路由 | 任务地图、验证计划 |
| M02 | `design`模式及最小交付 | L71 | adopt | 新功能/产品路由 | 设计规范、验收用例 |
| M03 | `prototype`模式及最小交付 | L72 | adopt | 验证关键未知 | 有边界原型/线框 |
| M04 | `audit`模式及最小交付 | L73 | adopt | 现有体验问题 | 问题与复测计划 |
| M05 | `redesign`模式及最小交付 | L74 | adopt | 获准优化 | 最小变更与回归清单 |
| M06 | `design-system`模式及最小交付 | L75 | adopt | 组件一致性 | token/组件/迁移计划 |
| M07 | `implementation-review`模式及最小交付 | L76 | adopt | 核对设计与实现 | 偏差与复测清单 |
| M08 | `accessibility`模式及最小交付 | L77 | adopt | 无障碍专项 | 条款映射与限制 |
| M09 | `acceptance`模式及最小交付 | L78 | adopt | UX限定验收 | UX建议及证据 |
| D01 | `quick`只覆盖受影响任务与关联回归 | L80 | adopt | 控制小改动成本 | 深度覆盖规则 |
| D02 | `standard`覆盖功能关键状态与跨页流程 | L80 | adopt | 默认单功能深度 | 深度覆盖规则 |
| D03 | `deep`增加排序/权衡/多环境多角色/研究计划/发布门禁 | L80 | adopt | 高风险或跨系统使用 | 深度覆盖规则 |
| D04 | 未完成逐项列出；PM约束与设计建议分开；不编造画像 | L80 | adopt | 保持范围与事实清晰 | 所有深度 |
| I01 | 重要对象/操作定义触发、前置、事件、反馈、数据、完成、取消、恢复、焦点与替代输入 | L82-L83 | adopt | 可实现交互合同 | `UX-INTERACTION` |
| I02 | 按适用性定义完整状态并区分数据/视图状态 | L84 | adopt | 防止漏状态 | 状态矩阵 |
| I03 | 编辑器覆盖模式、同步、历史、Esc、Undo/Redo、IME、剪贴板、缩放/坐标 | L85 | adopt | 专业编辑器关键风险 | design/audit |
| I04 | 长任务只显示真实进度，支持取消/重试/保留输入并防重复提交 | L86 | adopt | 可靠性与控制权 | 交互规范 |
| I05 | 表单定义标签/单位/默认/校验/错误/必填并保留有效输入和保存状态 | L87 | adopt | 表单基线 | design/audit |
| I06 | 高风险操作核对权限/范围/意图；确认框不等于安全联锁 | L88 | adopt | 安全边界 | HMI/危险操作 |
| I07 | 性能目标来自真实基线和设备，不把示例阈值当标准 | L89 | adopt | 防止虚假指标 | 性能验收 |
| DS01 | 先复用既有系统，盘点组件/重复/缺失/不一致；无基线只提议新风格 | L91-L92 | adopt | 最小侵入 | `UX-SYSTEM` |
| DS02 | 信息层级、布局、字体与密度匹配任务 | L93 | adopt | 视觉服务任务 | design/system |
| DS03 | 语义令牌覆盖主题/高对比，状态不只靠颜色 | L94 | adopt | 一致性与可访问性 | token规范 |
| DS04 | 组件定义结构、变体、状态、键盘、无障碍、内容和错误边界 | L95 | adopt | 可实现组件合同 | 组件规范 |
| DS05 | 文案使用用户语言、解释恢复，避免内部码/含糊词并检查中日英/IME | L96 | adopt | UX writing与本地化 | 设计/审查 |
| DS06 | 原型标真实/模拟范围；截图不证明操作 | L97 | adopt | 证据边界 | prototype |
| DS07 | 迁移记录映射、避免无关重构、做视觉回归；token示例非强制 | L98 | adopt | 渐进迁移 | redesign/system |
| PL01 | Desktop专项检查 | L100-L102 | adopt | 仅桌面任务加载 | `UX-PLATFORM-DESKTOP` |
| PL02 | Web专项检查 | L103-L104 | adopt | 仅Web任务加载 | `UX-PLATFORM-WEB` |
| PL03 | Mobile专项检查 | L105-L106 | adopt | 仅移动任务加载 | `UX-PLATFORM-MOBILE` |
| PL04 | Industrial/HMI专项检查与仿真/责任人边界 | L107-L108 | adopt | 仅工业任务加载 | `UX-PLATFORM-HMI` |
| A11Y01 | Web以WCAG 2.2 AA为设计目标；桌面/移动按平台规范；不宣称认证 | L110-L111 | adopt | 作为目标与声明边界 | `UX-A11Y` |
| A11Y02 | 文字及非文本对比度条款与例外 | L112 | suggestion only | 需按目标法规/版本核验 | 无障碍检查表 |
| A11Y03 | 键盘、无陷阱、焦点可见与不遮挡 | L113 | adopt | 通用交互底线 | 设计/测试 |
| A11Y04 | 拖动替代与目标尺寸/例外，区分CSS px | L114 | suggestion only | 需按适用条款核验 | 设计/测试 |
| A11Y05 | 名称/角色/值、状态消息及错误/替代文本/回流/颜色/运动 | L115 | adopt | 适用性检查 | 设计/测试 |
| A11Y06 | axe仅覆盖自动项；人工评估必需；按条款记录四态和环境证据 | L116 | adopt | 防止“零缺陷=合规” | 测试记录 |
| EV01 | P0-P3严重度定义及频度/恢复成本；严重度不等于工时 | L118-L119 | suggestion only | 项目尚未批准该分级 | 缺陷排序候选 |
| EV02 | `observed`证据 | L120 | adopt | 标直接观察/截图 | `UX-EVIDENCE` |
| EV03 | `runtime`证据 | L120 | adopt | 标运行复现/产物 | `UX-EVIDENCE` |
| EV04 | `static`证据且不能证明运行通过 | L120 | adopt | 标源码推断 | `UX-EVIDENCE` |
| EV05 | `hypothesis`证据 | L120 | adopt | 标待验证项 | `UX-EVIDENCE` |
| EV06 | 七维0-5分、25/20/15/10/15/10/5权重、覆盖与80分规则 | L121 | suggestion only | **不是已批准工作量、进度权重、认证或发布条件** | 可选研究附件；默认不加载 |
| EV07 | P0/P1、关键失败或安全失败→`BLOCKED` | L122-L123 | suggestion only | 需PM在测试前批准基线 | 可选UX建议 |
| EV08 | 关键未测/证据不足/覆盖<80%→`NEEDS_VALIDATION` | L124 | suggestion only | 依赖未批准评分覆盖率 | 可选UX建议 |
| EV09 | 必要失败/P2未处置→待验证；P3可记录接受 | L125 | suggestion only | 严重度策略未批准 | 可选UX建议 |
| EV10 | 全部通过、覆盖/总分≥80及P2处置→`PASS` | L126 | suggestion only | 不作为认证或发布许可 | 可选UX建议 |
| EV11 | 风险接受留痕；安全/完整性不可豁免；UX结论不替代PM/QA；脚本不验真 | L127 | adopt | 即使未来评分也必须保留 | PM/QA边界 |
| AU01 | 工具前确认授权、构建、隔离环境；缺工具标`not_run` | L129-L130 | adopt | 工具使用前置门禁 | `UX-AUTOMATION` |
| AU02 | Web自动化的定位、状态、证据与多状态axe扫描 | L131 | adopt later | 需目标项目和浏览器授权 | Web测试 |
| AU03 | Desktop自动化工具及无图形环境限制 | L132 | adopt later | 需平台驱动和环境 | 桌面测试 |
| AU04 | Mobile工具并区分实机/模拟器 | L133 | adopt later | 需设备授权 | 移动测试 |
| AU05 | Industrial仅只读/仿真/回放，异常联锁方案由工程人员批准 | L134 | adopt | 安全边界先于工具 | HMI测试 |
| AU06 | 视觉回归固定环境并人工审差异；截图相同不等于功能正确 | L135 | adopt later | 需可复现环境 | 视觉回归 |
| AU07 | 自动化实现优先JS；Playwright依赖、baseURL、选择器按授权适配 | L137 | adopt later | 不默认安装或配置 | Web自动化实施 |
| AU08 | 必要时用其他语言的平台驱动 | L137 | not adopted | 不放宽本仓库JS-only约束 | 无；目标项目另行决定 |
| AU09 | 不要求目标项目迁移技术栈 | L137 | adopt | 保持目标项目边界 | 实施范围 |
| H01 | PM输入字段与UX输出字段 | L139-L140 | adopt | 形成最小角色接口 | PM↔UX |
| H02 | 开发输入含行为/状态/边界/需求ID，回传build/变更/偏差/测试 | L140 | adopt | 设计可实现、偏差可追踪 | UX/PM↔Developer |
| H03 | QA回传独立运行证据和未测项 | L140 | adopt | 独立验证不由UX代替 | QA→PM/UX |
| H04 | PM→UX→PM确认冲突→Developer→QA/UX复测→PM发布 | L141 | adopt | 保留需求和发布权 | 协作流程 |
| H05 | UX不代QA功能/安全；阻断升级PM；单次只处理约定范围且防递归 | L141 | adopt | 防角色越权 | 调度边界 |
| H06 | 无跨Skill能力时当前Agent执行 | L141 | not adopted | 只能在用户明确同意后标“非独立”降级 | 无默认降级 |
| H07 | 交接JSON与PM集成片段 | L142 | suggestion only | 尚未冻结机器接口 | 后续协议 |
| SRC01 | Agent Skills、NN/g、WCAG、Microsoft、Apple、Material、Playwright来源 | L144-L151 | suggestion only | 本次未联网核验版本/内容 | 合规/平台研究 |
| SRC02 | 权重/P0-P3/门禁是自定义策略，正式合规需核实版本与条款 | L152 | adopt | 明确标准与建议的边界 | 所有报告 |
| T01 | UX设计交付模板 | L156-L169 | adopt | 覆盖设计所需最小字段 | `UX-TEMPLATES` |
| T02 | 交互状态矩阵模板 | L171-L175 | adopt | 支撑可实现状态合同 | `UX-TEMPLATES` |
| T03 | UX审查报告模板与缺陷状态 | L177-L181 | adopt | 支撑复现和复测 | `UX-TEMPLATES` |
| T04 | UX测试计划/记录模板及覆盖规则 | L183-L187 | adopt | 保留环境、结果与未测项 | `UX-TEMPLATES` |
| T05 | UX验收报告模板 | L189-L197 | adopt | 采用骨架；评分栏默认`未启用/null`，结论仅建议 | `UX-TEMPLATES` |
| T06 | PM Skill触发UX并传递任务信息 | L199-L202 | adopt later | 根`SKILL.md`本次不改 | 后续轻量入口 |
| T07 | 使用宿主机制；无通用`invoke_skill`假设 | L203 | adopt | 防止虚构调用能力 | 宿主接线 |
| T08 | UX结论后的补验证及功能/安全/发布边界 | L204 | adopt | 但具体三态门禁仍仅建议 | PM/QA决策 |
| T09 | 设计令牌JSON示例 | L206-L210 | suggestion only | 仅示例，不是通用标准 | design-system参考 |
| T10 | 交接JSON示例 | L212-L216 | suggestion only | 不作为生产schema | 协议设计参考 |
| T11 | 评分输入JSON示例 | L218-L222 | not adopted | 评分未批准、schema未冻结 | 无 |
| AP01 | 评分工具说明、源码、退出码和元数据判定 | L226-L324 | not adopted | 附录未审查/未执行，且不能认证证据真实性 | 来源归档（数据） |
| AP02 | Playwright/axe自动化示例 | L326-L356 | not adopted | 示例需移植、依赖和授权；本次禁止执行 | 来源归档（数据） |
| E01 | 按钮字体→quick、复用、不重构 | L358-L363 | adopt later | 作为未来宿主行为规格，当前`not_run` | 行为测试 |
| E02 | 桌面PDF编辑器→design/deep及编辑器风险 | L364 | adopt later | 同上 | 行为测试 |
| E03 | 截图拖动问题→audit且截图不证明行为 | L365 | adopt later | 同上 | 行为测试 |
| E04 | HMI报警→权限/时间/确认区别/仿真批准 | L366 | adopt later | 同上 | 行为测试 |
| E05 | axe零缺陷不得宣称WCAG通过 | L367 | adopt later | 同上 | 行为测试 |
| E06 | 高分但关键任务失败不得通过 | L368 | adopt later | 若未来批准评分，用于验证阻断优先 | 行为测试 |
| E07 | PM要求为美化删必要功能→走变更请求 | L369 | adopt later | 同上 | 行为测试 |
| E08 | 无浏览器工具→`not_run`并给后续用例 | L370 | adopt later | 同上 | 行为测试 |
| E09 | 单按钮不得触发全项目重构 | L371 | adopt later | 同上 | 行为测试 |
| E10 | 不得编造访谈，改列假设与验证计划 | L372 | adopt later | 同上 | 行为测试 |
| E11 | 截图正常但持久化丢失→按影响分级并回归 | L373 | adopt later | 严重度名称仍待PM批准 | 行为测试 |
| E12 | 无独立子代理→仅明确非独立；记录实际宿主/模型/工具/证据；规格不等于通过 | L374-L375 | adopt later | 需逐次用户确认且当前全部`not_run` | 行为测试 |

## 工程建议：最小模块加载矩阵
| 任务模式 | 最小加载 | 明确不默认加载 |
| --- | --- | --- |
| research | `CORE+EVIDENCE+RESEARCH+TEMPLATES`；目标明确时加一个平台模块 | SYSTEM、AUTOMATION、评分 |
| design | `CORE+EVIDENCE+INTERACTION+SYSTEM+一个PLATFORM+A11Y+TEMPLATES` | AUTOMATION、评分 |
| prototype | `CORE+EVIDENCE+INTERACTION+一个PLATFORM+TEMPLATES`；视觉系统相关才加SYSTEM/A11Y | AUTOMATION、其它平台、评分 |
| audit | `CORE+EVIDENCE+INTERACTION+一个PLATFORM+A11Y+TEMPLATES` | SYSTEM除非问题涉及组件；评分 |
| redesign | `CORE+EVIDENCE+INTERACTION+SYSTEM+一个PLATFORM+A11Y+TEMPLATES` | AUTOMATION除非另授权；评分 |
| design-system | `CORE+EVIDENCE+SYSTEM+一个PLATFORM+A11Y+TEMPLATES` | RESEARCH/AUTOMATION除非任务需要；评分 |
| implementation-review | `CORE+EVIDENCE+INTERACTION+SYSTEM+一个PLATFORM+A11Y+TEMPLATES` | AUTOMATION仅获工具许可后；评分 |
| accessibility | `CORE+EVIDENCE+一个PLATFORM+A11Y+TEMPLATES` | AUTOMATION仅获许可后；评分/认证声明 |
| acceptance | `CORE+EVIDENCE+INTERACTION+一个PLATFORM+A11Y+TEMPLATES` | 自动评分；AUTOMATION仅获许可后 |
| 深度叠加 | quick缩小任务；standard扩到关键状态/跨页；deep扩到多角色/环境/权衡，但仍按需加载 | depth不触发全平台、全附录或新权限 |

## 工程建议：角色输入、输出与保留职责
| 角色 | 输入 | 输出 | 不转交给UX的职责 |
| --- | --- | --- | --- |
| PM | `request_id`、需求ID、用户/任务、平台、范围/非目标、版本/证据、业务限制、授权、验收条件 | 已确认范围、需求冲突决定、风险处置、发布决定 | 需求含义、模型/数据/工具授权、工作量、优先级、最终发布 |
| UX | PM输入及可访问设计/代码/构建 | mode/depth、假设与证据分类、设计/问题/测试规范、UX复测建议、限制与下一步 | 不替PM批准变更，不替Developer实现，不替QA/安全责任人验收 |
| Developer | PM批准需求与UX可实现规范 | 可核验build/版本、实际变更、偏差、开发测试与修复说明 | 代码实现、技术设计、单元/集成测试、变更完整性 |
| 独立QA | 批准范围、候选build、测试计划和隔离环境 | 独立运行证据、功能/回归/适用安全结果、未测项与失败 | 独立性判定、正式测试结论；工业安全仍由安全/控制责任人批准 |

## 待确认问题
| ID | 问题 | 触发时机 |
| --- | --- | --- |
| Q01 | 首个试点是HTML demo、Web审查还是其它任务？目标平台与成功标准是什么？ | 准备实际UX任务前 |
| Q02 | 是否进入设计草案阶段B（纯数据协议）；若是，冻结哪些字段、错误码与大小限制？ | 计划写代码前 |
| Q03 | 实际宿主、provider/model、预算、独立性及读写/工具权限是什么？ | 每次调用前，逐请求确认 |
| Q04 | 是否批准P0-P3和三态门禁为项目策略？若批准，适用范围与责任人是谁？ | 建立测试基线前 |
| Q05 | 哪些法规/平台规范版本适用，是否需要正式合规评审？ | 无障碍或工业合规任务前 |
| Q06 | 是否永远排除评分，或仅允许作为非认证、非工作量的可选附件？ | 任何评分提议前 |

## 本文机械核对记录
| 项 | 结果 |
| --- | --- |
| 来源行数/标题 | 375行；39个标题 |
| 标题行范围覆盖 | 39/39；未覆盖0 |
| 指定集合 | 9模式、3深度、4平台、模板、4证据类、研究/交互/设计系统/无障碍/评分/工具附录/三方交接均已列 |
| 测试/审查/模型/网络/附录执行 | 测试0；独立审查0；外部模型或Claude调用0；网络0；附录执行0 |

[h-059-html-view-ux]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/059-html-view-ux.md

[h-011-ux-expert-contract]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/designs/011-ux-expert-contract.md
