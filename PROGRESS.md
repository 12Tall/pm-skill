<!-- pm-skill progress v1: generated, do not edit -->
# 进度

此文件是由计划库生成的快照，不是备份，不要手改。

| 汇总项 | 名称/值 | 已完成点数 | 总点数 | 百分比 | 节点数 |
| --- | --- | ---: | ---: | ---: | ---: |
| 计划版本 | 845 |  |  |  |  |
| UTC 日期 | 2026-12-25 |  |  |  |  |
| 根节点 | GitHub Issue：12Tall/pm\-skill | — | — | — |  |
| 根节点 | 技能可用性与后续改进计划 | — | — | — |  |
| 根节点 | pm\-skill 项目管理技能 | 127 | 127 | 100% |  |
| 根节点 | 错误模式表：同类错误第2次出现标为反复错误并建议升级为约束 | 8 | 8 | 100% |  |
| 根节点 | 提交推送C1/C3已验收增量 | 1 | 1 | 100% |  |
| 节点状态 | 计划中 |  |  |  | 1 |
| 节点状态 | 进行中 |  |  |  | 3 |
| 节点状态 | 受阻 |  |  |  | 0 |
| 节点状态 | 已完成 |  |  |  | 314 |
| 节点状态 | 已取消 |  |  |  | 4 |

## 没有百分比的原因

| 根节点 | 原因 | 叶子数 | 下一步 |
| --- | --- | ---: | --- |
| GitHub Issue：12Tall/pm\-skill | 缺已确认权重 | 13 | `workload.propose`后由用户`workload.confirm` |
| 技能可用性与后续改进计划 | 缺已确认权重 | 56 | `workload.propose`后由用户`workload.confirm` |

## 未完成

| 任务 | 状态 | 点数 |
| --- | --- | ---: |
| GitHub Issue：12Tall/pm\-skill | 计划中 |  |
| 技能可用性与后续改进计划 | 进行中 |  |
| ├─&nbsp;四端 /pmp 不经主模型：独立总结成待办并立即更新计划 | 进行中 | — |
| └─&nbsp;独立安装脚本：安装与更新时自动检测并注入各 CLI | 进行中 | — |

## 全部任务

| 任务 | 状态 | 点数 |
| --- | --- | ---: |
| GitHub Issue：12Tall/pm\-skill | 计划中 |  |
| ├─&nbsp;Issue \#2: \[Feature\] 以分支为计划/任务的基础进行开发 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;项目可选规则P5：按分支并行开发（注入文本与文档） | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;任务分支与worktree工具：建立、状态、逐个合并、清理已合并 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;测试结果缓存：按依赖闭包内容哈希复用已通过测试 | 已完成 | — |
| ├─&nbsp;Issue \#3: \[Feature\] 让产品约束贯穿派工、独立测试与交付验收，防止错误断言驱动破坏性修复（附 AB/BA 实测） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;约束扩展数据层：约束、适用节点、测试依据审查、交付核验记录 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;约束贯穿派工；返工前审查测试依据，冲突只阻断相关节点 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;交付核验与三分报告：任务完成、验收通过、发布授权 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;流程：调查后澄清、轻量/标准/严格三档、失败场景模板 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;统一阶段度量：耗时、工具次数、token、重试、管理开销 | 已完成 | — |
| ├─&nbsp;Issue \#4: \[Feature\] 在合并前发现并修复跨平台问题：按改动触发目标平台定向测试与回归（Windows 优先） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;平台风险分类与定向选测（显式比较基线） | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;轻量定向CI档（Linux/Windows/macOS，本机缺的平台才上Actions）、经同意请求与取结果、按平台区分未执行与通过 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;跨平台失败归因与复测关闭 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;可选规则P6“合并前跨平台验证”与本仓库试点 | 已完成 | — |
| ├─&nbsp;Issue \#5: \[Feature\] 支持按任务复杂度与风险调度主模型、子模型和领域专家，按需调整思考强度 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;T\-134: 派工前可解释的调度预览与单次覆盖 CLI | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;T\-135: 派工模型/强度与领域专家会诊限制（集成专家预检） | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;T\-136: 派工结果核对、额度/用量记录与版本校验 | 已完成 | 2 |
| ├─&nbsp;Issue \#6: \[Feature\] 统一所有模型的接入、验证与确认规范，任意 CLI 加载 pm\-skill 后自动恢复项目全貌和进展 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;T\-137: 统一的模型凭据隔离、分级预检与确认规范 CLI | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;T\-138: 宿主无关的项目只读恢复入口（project\.resume）与简报增强 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;T\-139: 每次加载流程（SKILL\.md）与多 CLI 自动恢复一致性回归测试 | 已完成 | 2 |
| └─&nbsp;Issue \#7: 新的约束 | 已完成 | — |
| 技能可用性与后续改进计划 | 进行中 |  |
| ├─&nbsp;install\.js安装与更新不含roles/角色卡 | 已完成 | — |
| ├─&nbsp;progress\-cli \-\-help未列出show命令 | 已取消 | — |
| ├─&nbsp;release\-pages测试在Windows上失败（短路径名、权限位、分隔符） | 已完成 | — |
| ├─&nbsp;沙箱HOME位于/home下时缺少\-\-tmpfs挂载（headless\-acceptance在TMPDIR=/home/\.\.\.时失败） | 已完成 | 2 |
| ├─&nbsp;Windows备份测试锁竞态（测试助手COMMIT无busy\_timeout） | 已完成 | 1 |
| ├─&nbsp;修复R\-ROLES在Windows CI上的12项新失败 | 已完成 | 2 |
| ├─&nbsp;CI full档加回macOS（仅供参考，不阻断） | 已完成 | 2 |
| ├─&nbsp;删除两份过时文档（保留ux来源原文） | 已完成 | 1 |
| ├─&nbsp;清理本机\.pm/历史产物、已合并远端分支 | 已完成 | 1 |
| ├─&nbsp;文档漂移修复与配置收尾 | 已完成 | 1 |
| ├─&nbsp;文档中Windows/macOS由“未测”改为“只经CI” | 已完成 | 1 |
| ├─&nbsp;README首屏只讲核心流程与上手，高级功能移入链接文档 | 已完成 | 3 |
| ├─&nbsp;README只面向技能用户；开发内容移至docs/development\.md，AGENTS\.md改指向 | 已完成 | 2 |
| ├─&nbsp;外部试用建议2–6的文档规则（派工输出、备份、worker契约、UI任务UX、原话先存） | 已完成 | 2 |
| ├─&nbsp;交付时一并生成并提交进度与甘特HTML | 已完成 | 3 |
| ├─&nbsp;docs/tasks、reports、designs共102个历史文件全文入库并从仓库删除，入站链接改为GitHub固定提交链接 | 已完成 | 3 |
| ├─&nbsp;批次键错误指明具体键，SKILL\.md补批次字段表 | 已完成 | 2 |
| ├─&nbsp;GitHub Actions测试矩阵：ubuntu/macos/windows × Node 22\.13\.0/26\.13\.1（仅手动触发） | 已完成 | 3 |
| ├─&nbsp;CI第2步：按平台修复或跳过失败测试，重跑矩阵 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;CI矩阵再设计：分级tier、已知失败基线、分类脚本、超时与自检 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;macOS：run\-control等Linux暂停测试按平台跳过，消除测试进程挂起 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;macOS：EILSEQ、install/nightly/progress\-file/backup等其余失败 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;Windows核心可用（纯JS）：备份fsync、文件占用、路径、POSIX夹具；Linux专有功能按平台跳过 | 已完成 | 8 |
| ├─&nbsp;CI永久移除macOS：full与standard相同 | 已完成 | 1 |
| ├─&nbsp;15个公开CLI未知命令/选项与缺必填项错误列出代码静态允许项 | 已完成 | 2 |
| ├─&nbsp;扩展项目与个人工作日历并统一甘特日期 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;甘特网页使用自定义日历排期 | 已完成 | 5 |
| │&nbsp;&nbsp;└─&nbsp;自定义日历文件与排期 | 已完成 | 5 |
| ├─&nbsp;自进化验收提示的差异限48 KiB | 已完成 | 3 |
| ├─&nbsp;命令模式stdout只保留最后4 MiB | 已完成 | 3 |
| ├─&nbsp;各模块“has invalid keys”消息改用共用生成函数 | 已完成 | 3 |
| ├─&nbsp;语义任务类型：宿主智能体提案、代码校验、用户确认 | 已完成 | 8 |
| ├─&nbsp;技能加载时读取最新进度 | 已完成 | 2 |
| ├─&nbsp;修复本机4项既有测试失败（advisor冻结回归、host\-integration孤儿命令、dependency\-impact\-cli、headless\-capacity） | 已完成 | 3 |
| ├─&nbsp;Antigravity CLI真实连接MCP服务测试 | 已完成 | — |
| ├─&nbsp;Claude Code真实连接MCP服务测试 | 已完成 | 2 |
| ├─&nbsp;2–3个外部真实项目试用并登记问题 | 已完成 | 5 |
| ├─&nbsp;pause\-more兼容测试补stdoutBytes/stdoutTruncated期望 | 已完成 | 1 |
| ├─&nbsp;用pi \-\-help探测所需参数：缺参数报PI\_UNSUPPORTED，真实pi测试按help跳过 | 已完成 | 3 |
| ├─&nbsp;为纯数据协议增加只读预检CLI | 已完成 | 5 |
| ├─&nbsp;queue\-pause兼容测试补stdoutBytes/stdoutTruncated期望 | 已完成 | 1 |
| ├─&nbsp;README开始使用加入可直接运行的命令 | 已完成 | 1 |
| ├─&nbsp;正式GitHub release v0\.3\.0（外部试用之后） | 已完成 | 2 |
| ├─&nbsp;正式GitHub release v0\.3\.1（试用建议三项之后） | 已完成 | 2 |
| ├─&nbsp;正式GitHub release v0\.4\.0（首次由Actions发布工作流执行） | 已完成 | 1 |
| ├─&nbsp;共享运行控制器与 run/jobs 运行中暂停（079 §4 C1） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;冻结 C1 共享运行控制器契约 docs/tasks/086\-shared\-run\-control\.md | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;实现 src/run\-control\.js 与 run/jobs \-\-control\-dir 及自测 | 已完成 | 8 |
| │&nbsp;&nbsp;└─&nbsp;C1 共享运行控制器独立黑盒验收与双版本全量回归 | 已完成 | 3 |
| ├─&nbsp;Linux cgroup v2 进程容器强化暂停（079 §4\.2 C2） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;冻结 C2 Linux cgroup v2 暂停契约 docs/tasks/087\-cgroup\-v2\-pause\.md | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;实现 src/cgroup\-freeze\.js 与 run/jobs/queue \-\-cgroup\-root 及自测 | 已完成 | 8 |
| │&nbsp;&nbsp;└─&nbsp;C2 Linux cgroup v2 暂停独立黑盒验收与双版本全量回归 | 已完成 | 3 |
| ├─&nbsp;SKILL\.md补工作量字段、done须证据与next为null的说明 | 已完成 | 1 |
| ├─&nbsp;修Windows上schema\-upgrade测试进程不退出（不依赖\-\-test\-force\-exit） | 已完成 | 1 |
| ├─&nbsp;原因表最多列10个根节点，其余合为一行 | 已完成 | 1 |
| ├─&nbsp;Actions工作流给GitHub issue/PR自动加标签 | 已完成 | 3 |
| ├─&nbsp;init输出gitIgnored（true/false/null） | 已完成 | 2 |
| ├─&nbsp;用户输入自动加常见标签（feature、bug等） | 已完成 | 5 |
| ├─&nbsp;新输入不打断当前任务；完成后按规则自动开启一个待办 | 已完成 | — |
| ├─&nbsp;进度文件与progress show说明没有百分比的原因与下一步 | 已完成 | 2 |
| ├─&nbsp;技能加载时检查有无新release | 已完成 | 3 |
| ├─&nbsp;正式发布改由GitHub Actions执行（推送vX\.Y\.Z标签触发） | 已完成 | 3 |
| ├─&nbsp;git\.checks\-summary/merge\-gate卡片run写明stdin输入 | 已完成 | 1 |
| ├─&nbsp;修复 pi /pmp 项目注册、安装和真实宿主旁路回归 | 已完成 | — |
| ├─&nbsp;runtime show/history/check在库不存在时返回NOT\_INITIALIZED且不建文件 | 已完成 | 2 |
| ├─&nbsp;核心验证与开发体验 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;补齐T019负向边界 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;分离默认回归与显式项目流程测试 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;验证运行配置上手链路 | 已完成 | 2 |
| ├─&nbsp;按本机CLI帮助探测实际能力及版本信息，在项目中记录并复用 | 已完成 | — |
| ├─&nbsp;将常用脚本或指令作为可检索模板存入项目计划库 | 已完成 | — |
| ├─&nbsp;核心能力：跨CLI通用接入（AGENTS\.md\+MCP\+现场恢复）与强化M9不打断约定 | 已完成 | — |
| ├─&nbsp;成果交付与分发 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;整理历史文档与合成HTML样稿 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;安装/更新/回滚与发布验收 | 已完成 | 5 |
| │&nbsp;&nbsp;└─&nbsp;改进前后对比预览与条件式nightly交付 | 已完成 |  |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;nightly权限/包范围/幂等与核验契约 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;受控打包与Actions/nightly自动化 | 已完成 | 5 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;nightly独立验收与授权实测 | 已完成 | 3 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;改进预览离线JSON到Markdown切片（历史验收） | 已完成 | 3 |
| ├─&nbsp;能力扩展 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;项目CLI的依赖与影响查询命令 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;登记的智能体回答为空时报告失败 | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;任务模型适用于任意智能体 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;本地证据核验 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;甘特网页使用本地时区与工作日历 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;需求收件处置 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;生成并随仓库提交进度快照PROGRESS\.md | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;按依赖、负责人与并行排期 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;排期使用本地时区、工时与休息日 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;按任务类型配置模型 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;树形表格命令 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;只读真实数据展示/导出 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;四类HTML数据与展示契约 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;数据库ER HTML视图 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;HTML统一筛选与可理解交互 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;甘特HTML视图 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;仓库结构HTML视图 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;只读快照与安全HTML导出 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;任务结构HTML视图 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;HTML四视图独立验收 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;版本、迁移与备份恢复 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;计划数据库备份与恢复命令 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;结构版本升级与失败回滚 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;变更影响、团队、依赖与预测 | 已完成 | 8 |
| │&nbsp;&nbsp;└─&nbsp;UX完整角色渐进接入 | 已完成 |  |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;经确认的UX最小真实用途验证 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;UX对HTML演示的职责与体验审查 | 已完成 | 1 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;UX路由及PM/开发/QA交接 | 已完成 | 3 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;UX全职责/模式/模块契约 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;UX角色路由与交接独立测试 | 已完成 | 3 |
| ├─&nbsp;自进化单次循环 | 已完成 | 5 |
| ├─&nbsp;设计README尚未实现与未验证能力的补齐方案 | 已完成 | 3 |
| ├─&nbsp;确认能力补齐的首期实施范围 | 已完成 | 1 |
| ├─&nbsp;限定 Windows 专属 H19 的非 Windows 跳过条件并复核全局共享 CI | 已完成 | — |
| ├─&nbsp;发布 v0\.9\.0：多 CLI 共享全局技能与定向核验修正 | 已完成 | — |
| ├─&nbsp;全局共享 pm\-skill：单源更新、宿主发现、迁移与回滚 | 已完成 | — |
| ├─&nbsp;提交全局共享功能并在任务分支验证 Windows 与 macOS | 已完成 | — |
| ├─&nbsp;宿主使用与控制 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;一次登记全部唯一的类型建议 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;建议任务类型 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;队列暂停支持无沙箱、agent与其它命令 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;暂停与恢复运行中的队列任务 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;pi真实技能加载验证 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;Claude Code同流程验证 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;调度、冲突保持与压缩 | 已完成 |  |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;Claude CLI只读顾问适配 | 已完成 | 3 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;Claude可选规划/只读复核契约 | 已完成 | 1 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;Claude当前版本与受限实际调用核验 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;Claude顾问独立fake\-CLI测试 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;按计划任务派工 | 已完成 | 5 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;宿主控制与可选顾问集成验收 | 已完成 | 3 |
| ├─&nbsp;Hacker增加逻辑错误审核（资源泄漏、队列上限、回收遗漏等） | 已完成 | — |
| ├─&nbsp;打开的Issue作为输入、标todo并修复 | 已完成 | — |
| ├─&nbsp;本仓库每天定时收件并修复Issue | 已取消 | — |
| ├─&nbsp;既有候选收尾 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;T005构造器独立复核 | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;HP001修复与独立回归 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;T012/U045交接收尾 | 已完成 | 2 |
| │&nbsp;&nbsp;└─&nbsp;T016交接声明候选处置 | 已完成 | 1 |
| ├─&nbsp;清理无引用的私有代码、重复的网页转义逻辑和过时的开发指令 | 已完成 | — |
| ├─&nbsp;强制约定完全暴露并可核验（不渐进式） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;T\-110b 加载时检查宿主执行机制并报告缺失（M6） | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;T\-110c 会话开始与每次压缩后由钩子注入全量强制约定 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;T\-110a 强制约定单一来源；SKILL\.md、MCP说明、项目AGENTS\.md受管区块 | 已完成 | — |
| ├─&nbsp;实施显式Hacker安全基线复核与常设约束分离 | 已完成 | — |
| ├─&nbsp;pi 被管理项目首次启用一键接入（AGENTS\.md、MCP、压缩与扩展指令） | 已完成 | — |
| ├─&nbsp;适配平台分支流程与中文书写规则写入技能与本仓库约束 | 已完成 | — |
| ├─&nbsp;跨 CLI 旁路需求指令 /pmp（独立模型梳理与延迟生效） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;pmp CLI 与 MCP 入口（录入、暂存状态与生效触发） | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;四宿主集成（pi、Claude Code、Codex、Antigravity CLI） | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;独立模型梳理相关计划与冲突整改提案生成 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;SQLite 暂存提案与延迟生效机制（结束/中断后 apply） | 已完成 | — |
| ├─&nbsp;托管项目的缓存、旧会话、中间文件与结果文件清理 | 已完成 | — |
| ├─&nbsp;项目可选规则：审查轮次、文档语言、只跑相关测试、发布复用CI | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;项目规则核心：预设、rules\.\*事实读写、CLI与能力登记 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;宿主注入与AGENTS\.md受管区块包含已开启的项目规则 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;通用“只跑相关测试”：Node内置测试器选择器与登记命令 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;通用“发布复用CI”：复用脚本与工作流模板，经同意写入项目 | 已完成 | — |
| ├─&nbsp;发布 pm\-skill v0\.7\.0 正式版 | 已完成 | — |
| ├─&nbsp;技能正式发布与免重配推荐档位 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;规则：任务说明、报告、现场记录写入documents而非\.pm Markdown | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;documents表与文件索引（结构升级） | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;零依赖stdio MCP服务（第1期：只读\+pm\_apply） | 已完成 | 8 |
| │&nbsp;&nbsp;├─&nbsp;本仓库\.pm文本导入数据库并删除原文件 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;用户文档62段超长文字改为表格/图，基线降到0 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;recommended预设：强/标准两档、hosts任意宿主、host只定强度 | 已完成 | 5 |
| │&nbsp;&nbsp;├─&nbsp;正式GitHub release v0\.2\.0（MCP \+ documents） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;本仓库运行配置切换到recommended（propose\+confirm） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;正式GitHub release v0\.1\.0 | 已完成 | 2 |
| │&nbsp;&nbsp;└─&nbsp;结构化优先规则与文档文字段落lint测试 | 已完成 | 3 |
| ├─&nbsp;发布 v0\.10\.0：项目清理与一致性要求 | 已完成 | — |
| ├─&nbsp;每次Release自动附带plan与gantt网页 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;本仓库nightly与正式版上传plan/gantt网页 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;用户GitHub项目Release网页工作流与安装能力 | 已完成 | — |
| ├─&nbsp;发布验证失败按平台分支单独CI修正后整合 | 已完成 | — |
| ├─&nbsp;发布工作流复用同一提交已全绿的CI结果 | 已完成 | — |
| ├─&nbsp;发布 pm\-skill v0\.5\.0 正式版 | 已完成 | — |
| ├─&nbsp;发布 pm\-skill v0\.6\.0 正式版并更新本机技能安装 | 已完成 | — |
| ├─&nbsp;项目自管理 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;使用技能登记当前改进子树 | 已完成 | 2 |
| │&nbsp;&nbsp;└─&nbsp;分批核对历史记录与工作量缺口 | 已完成 |  |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;增强指南未采纳建议评审 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;历史来源与剩余范围边界核对 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;本轮任务统一登记与管理Markdown去重 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;剩余叶子工作量核对与逐项确认 | 已完成 | 1 |
| ├─&nbsp;让模型从简介和角色导航找到已有能力，补充被管理仓库接入说明 | 已完成 | — |
| ├─&nbsp;按改动自动挑选每任务测试（test\-affected） | 已完成 | — |
| ├─&nbsp;一条命令跑全量测试（含旅程套件自动准备） | 已完成 | — |
| ├─&nbsp;本机测试静态检查：密闭性与Windows声明 | 已完成 | — |
| ├─&nbsp;AGENTS\.md测试规则：本地定向，正式版前全量与多平台 | 已完成 | — |
| ├─&nbsp;用 Claude CLI 独立核对低 Token 技能效果 | 已完成 | — |
| ├─&nbsp;跨 LLM 降 token 保准确架构与新能力长期门禁 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;阶段1：落地 Token 预算棘轮门禁与新能力开发规范 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;阶段2：实现 session\.boot 启动聚合与 input\.capture 轻量录入 | 已完成 | — |
| │&nbsp;&nbsp;├─&nbsp;阶段3：改造 brief/tree 高信噪比查询与可行动校验报错 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;阶段4：瘦身 SKILL\.md 与厚角色卡并下调预算基线 | 已完成 | — |
| ├─&nbsp;技能规则：先找已有MCP/技能/工具，再考虑安装，最后写脚本 | 已完成 | — |
| ├─&nbsp;版本升至0\.4\.1（patch，最后一步） | 已完成 | — |
| ├─&nbsp;版本升至0\.4\.2并推送v0\.4\.2标签 | 已完成 | — |
| ├─&nbsp;版本升至0\.5\.0（最后一步） | 已取消 | — |
| ├─&nbsp;监视MCP使用与相关对话（本机Web预览） | 已完成 | 8 |
| ├─&nbsp;无头派工记录与监视页面“无头派工” | 已完成 | 3 |
| ├─&nbsp;jobs与queue派工也记入无头派工记录 | 已完成 | 3 |
| ├─&nbsp;监视页面UX：修正刷新、可读格式、总览与导航、趋势图 | 已完成 | 5 |
| ├─&nbsp;注册 /pmp 并核实 Codex 的调用方式 | 已完成 | — |
| ├─&nbsp;安装技能自动注册旁路入口并跨 CLI 互测发布 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;分开验证 pi 运行时与项目两版 Node，保证 Windows 真机用例执行 | 已完成 | — |
| │&nbsp;&nbsp;└─&nbsp;验证旁路分析返回的澄清问题，兼容已暂存的旧格式 | 已完成 | — |
| ├─&nbsp;四端 /pmp 不经主模型：独立总结成待办并立即更新计划 | 进行中 | — |
| ├─&nbsp;角色\-能力路由重构与gh\-skill融合 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;角色\-能力注册表与只读查询CLI | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;MCP渐进暴露：元工具与按能力调用 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;SKILL\.md瘦身为角色路由 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;导入gh\-skill为git角色 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;确定性git助手：CI汇总与合并门禁 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;目标项目单库化 | 已完成 | 5 |
| ├─&nbsp;每次release写明全部变更（分组、不省略） | 已完成 | 3 |
| ├─&nbsp;独立安装脚本：安装与更新时自动检测并注入各 CLI | 进行中 | — |
| └─&nbsp;print\-before\-log测试不依赖运行速度（同一文件记录输出顺序） | 已完成 | 1 |
| pm\-skill 项目管理技能 | 已完成 |  |
| ├─&nbsp;文档统一写明未实现与未测的能力 | 已完成 | 2 |
| ├─&nbsp;已验收历史切片补录（不重复现有核心任务） | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;只读HTML文字设计（历史文档切片） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;合成静态HTML样稿（历史限定验收） | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;宿主集成方案（历史文档设计） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;UX需求整理及指定temp清理（历史切片） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;UX按需使用与确认契约（历史文档设计） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;证据清单纯数据一致性模块（历史验收） | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;能力状态清单（历史文档交付） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;交接声明v1契约（历史文档冻结） | 已完成 | 1 |
| │&nbsp;&nbsp;├─&nbsp;技能入口与上手指南（历史文档交付） | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;8b47fe6固定离线技能包（历史静态核对） | 已完成 | 1 |
| │&nbsp;&nbsp;└─&nbsp;固定技能包核心CLI旅程（历史窄范围） | 已完成 | 2 |
| ├─&nbsp;需求治理与基础信息 | 已完成 |  |
| │&nbsp;&nbsp;└─&nbsp;建立私有仓库与需求基线 | 已完成 | 2 |
| ├─&nbsp;确定性项目管理核心 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;进度计算与工作量口径 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;工作量提案确认与加权进度计算 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;修复工作量扩展前缀LIKE通配误判 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;修复百分比半分位浮点舍入错误 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;工作量与进度核心实现、自测及接口文档 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;工作量与进度独立验收和集成复跑 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;问题与风险闭环 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;最低Node版本尚未实测 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;最低Node版本兼容性验收与必要修复 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;修复Node22原生SQLite提示污染CLI输出 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;双Node版本独立兼容性矩阵与主控复验 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;问题/风险专门台账与处理任务关联 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;台账SQLite大整数边界错误分类 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;台账存储关联数量上限复检 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;台账SQLite文本CHECK与JS合法文本不一致 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;台账文本解码保真与SQLite编码兼容 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;Node22台账存储标识符截断导致误接受 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;恢复台账schema版本的正数CHECK约束 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;构造器完整性检查使用一致读取快照 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;独立台账核心、CLI与自测说明 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;台账独立契约验收 | 已完成 | 3 |
| │&nbsp;&nbsp;└─&nbsp;每项目SQLite、来源、澄清与计划树 | 已完成 |  |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;修复稀疏数组产生虚假成功和审计 | 已完成 | 1 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;修复简报与树的读取快照不一致 | 已完成 | 2 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;纠正把in\_progress误判为进度百分比的测试断言 | 已完成 | 1 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;├─&nbsp;每项目数据库基础实现、示例与自测 | 已完成 | 5 |
| │&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;└─&nbsp;每项目数据库基础独立验收与集成复核 | 已完成 | 3 |
| ├─&nbsp;跨智能体工具集成 | 已完成 |  |
| │&nbsp;&nbsp;├─&nbsp;pi、Claude Code与Antigravity的真实跨宿主验证 | 已完成 | 2 |
| │&nbsp;&nbsp;├─&nbsp;模型调度和子智能体交接 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;通用无头命令、时间与任务循环；自进化限本仓库 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;新增任务的执行连续性与冲突处理 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;冲突隔离与安全保持适配 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;新增任务冲突及安全保持契约 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;任务插入及保持恢复独立验收 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;受控调度及交接适配实现 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;有余量时自动并行无冲突任务 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;模型调度与交接执行契约 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;调度与交接独立验收 | 已完成 | 3 |
| │&nbsp;&nbsp;├─&nbsp;70%压缩、连续次数上限与新会话恢复适配 | 已完成 |  |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;Antigravity CLI压缩次数上限与现场 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;Claude Code压缩次数上限与现场 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;另一宿主的压缩次数上限与现场 | 已取消 | — |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;70%/最多5次及恢复契约 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;宿主压缩触发、上限提醒与现场保存 | 已完成 | 5 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;其它宿主的压缩次数上限由使用者按需扩展 | 已完成 | 1 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;pi按每个模型的上下文窗口计算70%压缩点 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;压缩策略与检查点数据逻辑 | 已完成 | 2 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;├─&nbsp;压缩与恢复独立验收 | 已完成 | 3 |
| │&nbsp;&nbsp;│&nbsp;&nbsp;└─&nbsp;其他智能体宿主及自动压缩触发未端到端核验 | 已完成 | 1 |
| │&nbsp;&nbsp;└─&nbsp;首次运行配置与用户确认 | 已完成 | 5 |
| └─&nbsp;自管理演示与验收 | 已完成 |  |
| &nbsp;&nbsp;&nbsp;└─&nbsp;必要的HTML演示 | 已完成 | 1 |
| 错误模式表：同类错误第2次出现标为反复错误并建议升级为约束 | 已完成 |  |
| ├─&nbsp;T\-140: 错误模式扩展表存储、校验与反复判定（src/error\-pattern\-store\.js） | 已完成 | 3 |
| ├─&nbsp;T\-141: 反复错误升级为约束提案与派工/审查提示注入（src/node\-dispatch\.js） | 已完成 | 3 |
| └─&nbsp;T\-142: 错误模式 CLI 入口、文档与端到端回归测试（src/error\-pattern\-cli\.js） | 已完成 | 2 |
| 提交推送C1/C3已验收增量 | 已完成 | 1 |
