# T-009 / HP-001：限定修复与独立复核

状态：U-033当前原话`继续`，直接答复一次限定修复、正常完成后一次独立复核的问题；本文件冻结后不按进度改写。编号仅文档，未同步数据库。原[六API冻结契约](009-host-protocol.md)完全不变。

## 事实、工程计划与边界

已确认：U032两个上下文均正常完成，原自测32、独立29、联合61在两个精确Node通过，但主控纯内存深层畸形输入均得到RangeError/code:null，违反INVALID_ARGUMENT契约。HP-001未关闭，旧RESULT/FINAL-CHECK/错误及过程修正保留。

U033仅新批准两个顺序的`openai-codex/gpt-5.6-sol`开发上下文：`host-protocol-hp001-fix`一次；主控核验正常完成/READY/范围/哈希后`host-protocol-hp001-review`一次。安全设置不变，每个1190秒TERM+至多10秒清理，总<=1200秒；不复用U032/台账旧额度。不自动第三上下文、重启、换模型、规避提供方检查。开发worker模型请求不等于产品host/业务模型调用。

工程目标：修复严格纯数据校验在畸形深层对象上泄漏无契约错误码的同源问题；保持六API、合法输入、声明边界和所有状态语义。不得改契约、删除/弱化旧断言、扩大接口或顺带修改其它业务。

## 读写范围

初始63个非忽略文件除requirements和三个代码/测试文件外59个保护；旧130项证据先核验，旧候选另存`.pm/baseline-host-protocol-before-hp001/`。该基线只读，只有package.json、新模块、原两测试，无数据库/会话。

| 角色 | 唯一可写范围 |
| --- | --- |
| 修复 | `src/host-protocol.js`；`test/host-protocol.test.js`仅在原文件完整字节前缀之后追加；`.pm/reports/host-protocol-hp001-fix/**`；`.pm/reviews/host-protocol-hp001-fix.md` |
| 独立复核 | `test/host-protocol-acceptance.test.js`仅在原完整字节前缀之后追加；`.pm/reports/host-protocol-hp001-review/**`；`.pm/reviews/host-protocol-hp001-review.md` |
| 主控 | requirements、本轮任务/报告/新checkpoint、任务包、开发运行/主控证据、只读基线副本 |

`docs/host-protocol.md`、原冻结任务、旧报告/checkpoint/manifest/RESULT以及所有其它产品/HTML/测试/配置冻结。共同可读：AGENTS、requirements、两份T009契约、U033决策、BEFORE和原EDGE-CHECK；设计成功后可读三个候选文件/指南及相关角色报告。不得读真实SQLite、用户会话、认证文件或旧私有日志。不得派更多worker。作用域是协作约定，不是OS沙箱。

## Plan / Do / Check / Act

- 修复先成功写自己的PLAN，再产品写入/执行；独立方必须先成功写DESIGNED，**之后**才能读候选实现、自测、原独立测试、指南、修复报告或基线代码。先读契约/已公开的HP-001复现允许，不读取实现来反推设计。
- 主控已确认的原复现：`let nested=null; for(let i=0;i<12000;i++) nested={extra:nested}; validateTaskEnvelope({extra:nested});`。修复前两个Node均RangeError/code:null，应抛Error且code=INVALID_ARGUMENT；不要求精确message。
- 新回归名称包含`HP-001`。除原12000层复现，还独立覆盖该共同校验路径在六个公开入口的深层畸形对象/数组或错误类型位置；不得只特判这一个根对象。覆盖深层循环/额外键/getter不执行、共享非循环引用、输入不变及合法结果脱离，选择适量有界数据，不制造无穷/资源耗尽。
- 保持null原型、稠密数组、所有原类型/枚举/数量限制、INVALID_STATE区分、所有原状态与reasons。必要的内部防护须说明为何不拒绝任何合法schema；不能随意添加更窄的公开深度/字段限制或用宽泛异常转换掩盖未知内部失败。
- 保留原32自测和29独立文件字节前缀。可在同一已授权上下文/预算内修正自己新追加的测试或runner，但每次先保留原文件/输出和依据；不得改旧前缀、改被测预期使缺陷通过。修复方不改独立测试，独立方不改源码/自测。新发现超范围时记FINDINGS/BLOCKED，不擅修。

## 精确验收命令与证据

Linux x64两个既有二进制，不下载/安装：
- `/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`（22.13.0）
- `/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`（26.13.1）

仅显式选择`test/host-protocol.test.js`和`test/host-protocol-acceptance.test.js`；禁止npm test、发现式全仓套件和旧ledger验证器。历史107/152/HTML8不并入计数。全部测试用`--test --test-reporter=tap`，记录唯一TAP汇总tests/pass/fail/cancelled/skipped/todo及原始输出，不以exit0代替载荷断言。

两角色均核对版本、模块/两测试语法，并分别运行自测、独立、联合；在自己报告目录下SYNTHETIC中文空格最小副本中再次联合/语法检查。副本只放package.json、新模块、两协议测试，finally清理，不复制其它src/tests/.pm/SQLite/session。

必须另有**真实旧候选红例**：在自己的最小临时目录中使用只读基线的旧module、package和自己带新增回归的测试文件，双Node显式运行该文件。应是新增HP-001断言捕获原错误分类问题而红；原测试不应失败，不能仅以任何非零退出冒称有效红例。保留旧module哈希、每个失败测试名/断言错误、退出/信号及数量；随后修复版同回归绿。不得通过flag/mock替换错误结果或改基线使它红。实际测试文件总数/新增组数由交付证据确定，不预填成功数量。

普通bash timeout=20秒，单套件=120秒，有界批量<=300秒；spawnSync.timeout对应20000/120000毫秒。所有子进程复制环境，仅删除NODE_OPTIONS、NODE_NO_WARNINGS、NODE_REDIRECT_WARNINGS、NODE_PENDING_DEPRECATION；不打印其余环境，不抑制warning制造绿结果。每个执行批次用新证据文件保存，不覆盖首轮失败/中间输出；没有无限runner循环授权。

主控另复跑双Node/最小副本矩阵，并重放原EDGE-CHECK合成命令在旧基线和修复候选上核对红/绿。这是主控验收，不代写独立回归。

## 输出、门禁与阻塞上报

各角色输出PLAN或DESIGNED、FINDINGS.json、所有批次command-results、EVIDENCE-MANIFEST.json、review和READY：

```text
{task:'T-009-HP001-FIX'或'T-009-HP001-REVIEW', completed, ready,
 reviewCompleted:仅review需要, verdict:'ACCEPT_PURE_PROTOCOL_ONLY'|'DO_NOT_ACCEPT',
 blockers:[], codeFiles:{模块/自测/独立/指南路径:sha256},
 commands:[真实摘要], evidenceManifest:'自己的路径'}
```

manifest只列真实可核验文件，不循环hash自身/READY。异常/未完成/超时/模型错误保留原输出、ready:false/BLOCKED；不得声称已暂停。主控核对实际响应模型集合、最后assistant stopReason、最终agent_settled、单次OS退出、工具完成/队列、PLAN/DESIGNED先后、所有写入/bash范围、旧前缀与新哈希。READY或exit0不单独代表完成。

无SQLite（包括合成库）、真实库/用户会话、产品宿主/业务模型接线、设置变更、台账重试、runtime/权重确认、Git发布。就算本轮通过，也只接受纯协议，不证明真实调度/安全暂停/严格50%触发/认证/跨宿主兼容；这些仍未知或未实施。
