# T009 / HP-001：修复上下文被拦截，独立复核未启动

> **后续（2026-12-08）：** 下文记录当时状态；HP-001 后已修复，宿主协议在[T047](../tasks/047-host-protocol-finish.md)（提交 `f2828aa`）验收通过；仍仅为 API，不执行派工。

## 已确认事实

U033当前原话`继续`，直接确认一次限定修复，正常完成后另用独立上下文复核一次；保持gpt-5.6-sol/安全设置，各最多20分钟，仅合成数据，不接宿主或数据库，遇拦截/超时不自动重试。旧U032上下文已结束且额度耗尽，本次不是自动重启或复用旧会话。

原T009阶段双Node自测32、独立29、联合/中文空格61通过，但HP-001原12000层extra对象均RangeError/code:null，不是契约INVALID_ARGUMENT。原`.pm/reports/host-protocol-main/RESULT.json`/`FINAL-CHECK.json`和130项证据核验后冻结；旧61绿不关闭缺陷。

## 本轮计划（不等于已执行）

见[限定修复契约](../tasks/009-host-protocol-hp001.md)。本轮63个既有非忽略文件除requirements和三个候选代码/测试外59个保护；旧package/module/两测试复制到只读`.pm/baseline-host-protocol-before-hp001/`。实现只修源码并追加自测，独立方只追加独立回归，原32/29完整字节前缀不变。原指南、六API契约及台账/HTML/宿主设计成果不变。

顺序：修复一次 → 主控正常结束/证据门禁 → 独立复核一次 → 主控双Node/中文空格/原复现红绿验收。PLAN/DESIGNED分别先于产品修改/候选读取，逐批保留原输出，不把runner批次当成上下文次数。

## 当前状态

任务包/launcher已冻结，11条元数据/语法预检通过。修复上下文于2026-11-30T06:45:06.867Z启动一次（worker/timeout PID1460721；launcher1460714），在06:49:04.255Z结束，用时237387ms，未触发1190+10秒超时。

实际响应模型均为openai-codex/gpt-5.6-sol；最终assistant事件5698为`error`，提供方原文包含`This content was flagged for possible cybersecurity risk`。最终settled事件5701为aborted:false，OS退出0、无signal/spawnError、stderr空，PID已不存在。**这些不抵消模型错误；修复未正常完成，不是暂停。** 原始错误保存在本地开发run和`provider-block.json`，不按提供方提示改写请求以绕过检查。

### 已留下但未验收的部分成果

- PLAN事件2243/成功2244早于产品编辑2331/2332，两个编辑成功结束；源码只将共同递归克隆替换为显式栈，原六API/schema不变。这是静态差异观察，不是功能正确性结论。
- 自测文件保留原32组完整字节前缀，追加3个HP-001测试组，**均未执行**；独立测试文件/指南完全未改。没有本轮35/35、64/64或任何新绿计数。
- 18次工具调用为14 read、2 edit、2 write，全部有成功结束；**0 bash、0产品测试命令**。只有PLAN和run-checks.mjs，没有READY、manifest、FINDINGS、review或命令结果。
- 未执行runner草稿含`os.tmpdir()`目的地与角色报告目录约定不一致、先红例后采集版本会令前两条nodeVersion为null的问题；仅记录为草稿审查事项，没有发生相应目录写入或测试失败。保留原件，不由主控修正/代跑。
- 59个保护文件、130项选定历史证据哈希、旧基线副本及冻结契约核对不变；旧ignored历史没有全盘库存，范围审核不是操作系统隔离证明。

### 门禁和剩余额度

`FIX-GATE.json`为`FIX_PROVIDER_BLOCKED_INDEPENDENT_START_NOT_ALLOWED`，implementationCompleted/mayStartIndependent/mayRunMainAcceptance/productAccepted均false。U033修复启动1/1已用；独立启动0/1尚未使用，但前置门禁不满足，未建立review运行/会话，也不能挪作第二次修复。主控计划中的28条产品矩阵/旧版红例/原EDGE重放**未运行**，验证脚本仅作语法检查。无自动重试或模型替换。

HP-001仍open，T009未验收、未交付。旧61绿证据只属于原候选，不转移到本轮部分改动。本轮收尾只接受准确的阻塞交接与静态完整性，不接受产品功能。

本地证据目录：`.pm/reports/host-protocol-hp001-main/`。关键记录：BEFORE、decision-U033、TASK-FREEZE、fix-ended-1796021476974、fix-edits、provider-block、UNEXECUTED-RUNNER-NOTE、FIX-GATE；最终RESULT/FINAL-CHECK记录本次阻塞与静态核对，不改写旧T009或T005历史。

## 不变边界

没有SQLite（含合成）、真实库/私有用户会话/认证读取、产品host或业务模型接线、宿主设置、台账重试、runtime/权重确认、Git发布。数据库revision41只是历史，U033/T009文档号未核对数据库分配；同步仍DEFERRED。即使后续纯协议通过，也不证明实际调度、安全暂停、严格50%触发、认证或跨宿主功能。
