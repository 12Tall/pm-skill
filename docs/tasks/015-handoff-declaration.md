# T015：版本化交接声明契约冻结

## 1. 目标、来源与状态

U054当前直接输入“继续”，承接T014之后“冻结版本化交接协议范围与验收契约”的下一步。该编号仅为文档标签，未分配数据库ID。此轮主控设计/静态验收；**CONTRACT_FROZEN_NOT_IMPLEMENTED**不是产品实现或新的worker启动许可。

关联R004/R006/R007/R008/R009/R011/R012/R013/R028/R029/R033与U046的ENH-02/09/10部分。已确认需求是确定性校验、明确交接、独立测试、保留失败和不冒充真实能力；精确schema/API/限额是工程选择，唯一规范见[设计契约](../designs/015-handoff-declaration.md)。不把附件示例批准或旧READY字段自动升级为授权。

已确认事实：T013提供清单声明校验并已限定交付；T014完成能力/交付清单文档；T005、HP001、T012/U045仍阻塞且旧额度不增加。U045曾缺8个必需READY键，codeFiles形状不符，CHECK漏清单，Findings缺open/resolved；这些是历史教训，不是本轮重测或补交接。

## 2. 本轮范围、接口与非目标

仅新增：

- `docs/tasks/015-handoff-declaration.md`：来源、当前范围和未来验收。
- `docs/designs/015-handoff-declaration.md`：v1唯一字段/接口/诊断规则。
- `docs/reports/015-handoff-declaration.md`：本轮结果与限制。

本地证据只写`.pm/reports/handoff-contract-main/**`与`.pm/checkpoints/T015.md`。读取需求/AGENTS、T013/T014契约、选定旧交接与负门禁、Git及选定历史hash。先保护86个既有非忽略文件、1438个选定历史绑定；不把该选择称为全ignored库存。

本轮可执行代码仅新主控静态/元数据助手，不导入/执行产品或原一次性脚本，不实现原型、运行未来验收逻辑或TAP。不改README/SKILL/AGENTS/requirements、旧契约、源码/测试/配置或封存证据；不派worker、不访问SQLite（含合成）、真实数据、私有session/密钥、宿主SDK、业务UX、网络/安装/远端。数据库同步DEFERRED；无新点数/runtime/业务模型确认。

待交付接口是文档，不是可调用函数。未来`createHandoffDraft`、`validateHandoffDeclaration`、`assessHandoffDeclaration`的签名/闭合表/无副作用边界已在设计冻结；现在不可声称它们通过了测试或已存在。

## 3. 本轮文档验收

| 编号 | 条件 |
| --- | --- |
| C01 | 已确认事实、工程选择、未实现/待执行边界分开，输入来源不冒充历史直接原话 |
| C02 | 三API分工、唯一字段表、草稿保守值、输入限额/错误类别/脱离输出明确 |
| C03 | 任务/run/attempt/model、必需产物与codeFiles精确形状、T013覆盖/保留绑定不可绕过 |
| C04 | 当前与继承计数独立；保留失败；无真实身份/文件/内容/生命周期/批准证明 |
| C05 | 下列32个未来验收维度全部not_run；旧门禁/授权/模型分工保持 |
| C06 | 仅三新公开文件；86保护文件/1438历史绑定不变；链接仅指HEAD或本轮新文件 |
| C07 | 静态检查和主控完整分段语义读审完成；hash/生成器输出不代替阅读证明 |
| C08 | 主控读审精确暂存差异后，只本地提交三文件，回读父提交/path/blob/空索引；不push/merge |

静态工具固定Node26.13.1，普通工具20秒、spawnSync 20000毫秒。仅清理约定四个Node选项/警告环境变量，不打印值。测量叶保存binary/args/cwd/version/超时单位/时长/exit/signal/error/原始流/字节/SHA；外层引导未独立测量的内容不补造。

## 4. 未来产品验收矩阵（全部not_run）

这些是实现前的行为规格，不是本轮静态测试，也不是已分配的测试数量。独立测试须按黑盒字面量oracle自行设计；顶层test数按实际运行另计，不能把32行表算作32个已通过测试。

| ID | 必须覆盖 | 当前状态 |
| --- | --- | --- |
| H01 | 草稿完整形状、全部保守值；预期身份不复制为已观察身份；草稿必blocked | not_run |
| H02 | implementer当前执行正例与tester独立声明正例；输出全部固定false/effects | not_run |
| H03 | inherited_only与mixed正例；当前0的合法交接收据，历史计数不并入当前 | not_run |
| H04 | 每层逐个删必需键，含七字段Inherited/八Artifacts/四Findings；拒绝别名 | not_run |
| H05 | 每层未知键/错误版本/类型/标量/字面量；productAccepted:true拒绝 | not_run |
| H06 | 所有nullable位合法null由关系门禁阻塞；不可用null掩盖非nullable缺项 | not_run |
| H07 | 六身份字段逐一不匹配；未报告身份；role独立标志的双向要求 | not_run |
| H08 | completed/ready/evidenceComplete/verdict逐一阻塞；PASS加blocker仍阻塞 | not_run |
| H09 | Findings open/resolved冲突、blocker不在open、两处blockers不一致、偏差保留 | not_run |
| H10 | CodeMap缺/多路径、嵌套File/别名错误；候选指南与测试不因非源码被省略 | not_run |
| H11 | 每个artifact null、重复artifact角色path、manifest控制路径错配 | not_run |
| H12 | CHECK等额外排除、自有遗漏、必需集合缩水；不能通过只列正确hash逃避 | not_run |
| H13 | inventory缺失与T013全部14类诊断透传；wrapper不放宽T013预算/规则 | not_run |
| H14 | E中每类来源分别缺Q/I/M；controls与必需项冲突；未观测不误报mismatch | not_run |
| H15 | File仅bytes/仅sha/同时错误；CodeMap的SHA与I不符；metadata互相矛盾 | not_run |
| H16 | 本轮N自有盘点、继承非自有；B.preserved/继承/历史失败的P漏项与错绑定 | not_run |
| H17 | 当前receipt/results与commands/check对应；0计数不允许缺收据/结果 | not_run |
| H18 | 三executionPolicy逐一反例；当前最小命令计数，继承不得填充当前缺额 | not_run |
| H19 | 继承task不符、run复用/重复、候选键集或任一hash变化、四引用别名 | not_run |
| H20 | 原失败/负门禁/修正前证据保留；声明遗漏的发现边界与外层Binding责任 | not_run |
| H21 | 40个本地理由逐个触发；合并、多条、去重、UTF-16排序及数组重排稳定 | not_run |
| H22 | checked计数准确；未知为null不记0；继承计数按runId排序但不求和 | not_run |
| H23 | Id/ModelToken全串、换行/大小写；Count/PositiveCount/Attempt边界与-0 | not_run |
| H24 | Path/Bytes/SHA复用T013规则；中文/内部空格；控制/代理对/路径非法形态 | not_run |
| H25 | 所有唯一集合重复、业务上限±1；跨集合合法共享与相互矛盾分别检查 | not_run |
| H26 | 普通/null原型/冻结/共享非循环输入；三API深度脱离、不变性和跨调用隔离 | not_run |
| H27 | own __proto__在闭合层拒绝、CodeMap合法动态键保留；继承setter不触发 | not_run |
| H28 | getter调用数0，setter/symbol/隐藏/稀疏/扩展数组/其它原型/循环拒绝 | not_run |
| H29 | 深度/值/字符串/键/数组预算，12000层受控INVALID_ARGUMENT；不可达边界不谎称正例 | not_run |
| H30 | validate只管形状，assess收集全部关系理由；create校验Binding且不改输入 | not_run |
| H31 | 相互一致伪声明可过但不证明真实能力；静态审查无I/O/旧受阻依赖或额外export | not_run |
| H32 | 双精确Node、原仓/中文空格最小副本；独立设计顺序/完整交接/真实生命周期 | not_run |

## 5. 未来实现分工与执行包前置

不是本轮启动指令。真正启动前另冻结任务包、模型/次数/预算、候选与历史绑定、原始命令记录及完整交接schema；不能用这个尚未实现的校验器为自己的首次交付自动背书。

- 实现上下文：`openai-codex/gpt-5.6-sol`；拟写`src/handoff-declaration.js`、`test/handoff-declaration.test.js`、`docs/handoff-declaration.md`及自己的新证据根。读本设计/任务、T013契约和只读source；先PLAN后实现，不改其它产品/自测前缀或旧证据。
- 独立上下文：同模型的另一个新上下文；拟仅写`test/handoff-declaration-acceptance.test.js`及自己的新证据根。先完整读契约并交付DESIGNED，再读候选；不修改source/self/指南，不复制自测冒充独立oracle。
- 主控：规划、审计、补充验收和有限交付；不能代写产品修复、独立结果或伪造worker完成。worker范围是协作约定，不是OS沙箱。
- 拟定新预算：实现一次，正常完成且主控完整门禁通过后独立一次；各1190秒执行+最多10秒清理。普通工具20秒、单产品命令120秒、批次300秒；bash单位秒、spawnSync单位毫秒。**当前启动0次；尚未发放执行包，不借本轮“继续”重用任何旧额度。**
- 必需独立于schema的门禁：实际model、最终assistant stop、settled非aborted、进程/tool全部结束、队列/重试/超时、设计先后、文件范围、原始命令流、完整交接与内容审计。OS0/READY/PASS/绿数任一均不足；缺口只阻塞受影响阶段。

未来只允许显式选定产品命令，不运行npm test、通配发现或旧SQLite/host/expert/ledger套件。每个二进制先记录`--version`，语法`--check`；失败、原始输出、夹具/检查器修正及未测项不覆盖。

```text
/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node  => v22.13.0
/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node  => v26.13.1
NODE --test --test-reporter=tap test/handoff-declaration.test.js
NODE --test --test-reporter=tap test/handoff-declaration-acceptance.test.js
NODE --test --test-reporter=tap test/handoff-declaration.test.js test/handoff-declaration-acceptance.test.js
```

最小副本恰好package.json、只读T013 source、本轮source/self/independent共五文件，在各自新证据根的`中文 空格`下；前后比较bytes/hash，仅删除自己创建的副本。独立文件尚不存在的实现阶段不运行联合/副本矩阵。当前这些命令全部not_run，也未复制产品文件。

## 6. 阻塞上报与待确认边界

来源不符、保护hash变化或契约矛盾：保留失败，只停受影响设计/交付，不丢弃无关工作。未来worker拦截、超时、实质缺陷或不完整交接：保留原输出/部分成果，明确已做/未做；不自动循环、换模型、规避检查或用结束冒充暂停。必要修复另列范围/额度。

本设计没有需要重新询问的宿主顺序或UX默认候选问题。下一项需要的是新的实现/独立测试执行包与启动边界，不是补写旧READY；真实观察器、完整内容验证、身份认证和调度仍是后续独立工作。根入口对齐、T007交付、真实库/权重/runtime/UX确认也未由本轮完成。
