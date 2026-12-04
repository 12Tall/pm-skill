# C3：runtime 首次上手旅程有限验收

## 结论与范围

已完成 C3 首轮覆盖返工、独立验收及四次主控新副本复跑。此次交付是**黑盒测试覆盖补强**，不是 runtime 产品实现修复；未复现产品缺陷。

目标固定为 `dist/pm-skill-8b47fe6/pm-skill`，Linux x64、Node **22.13.0 / 26.13.1**。仅使用公开项目/runtime CLI、全新合成项目和 `SYNTHETIC TEST ONLY` 数据。真实项目状态以 SQLite 中 `IMPR-C3` 及项目 CLI 回读为准，本报告不是并行任务台账。

契约：
- `docs/tasks/024-runtime-journey.md`
- `docs/tasks/024-runtime-journey-review-fix.md`

## 改进点 → 前 → 后 → 证据 / 限制

| 改进点 | 前 | 后 | 证据 / 限制 |
| --- | --- | --- | --- |
| 确认态配置替换 | 首轮先撤销再改配置，没有证明旧确认仍有效时会失效 | 新场景在完整 confirmed 状态、已知非空 actor/evidence 下替换 host、dispatchMode 和三个 model | 两套测试各追加第九组；不执行模型或派工 |
| 完整状态预期 | 部分步骤只查 state/confirmedBy | 对不同配置、同配置重提、再确认及撤销完整比较 profile/history；pending 的两个确认字段均为 null | 预期由已知合成字段构造，不复制返回 profile |
| 非空业务项目隔离 | 未逐次覆盖 confirm/revoke/check 的非空业务视图 | 先初始化 runtime 表，再 seed user 来源、confirmed 事实、planned 叶子及关联 open 问题；逐次完整比较 info/tree/brief/next/history/progress | 覆盖 propose、confirm、成功 check、revoke、失败 check；仅承诺逻辑视图不变，不承诺 SQLite 物理字节不变 |
| 原有边界保护 | 八组已有版本分离、隔离及拒绝场景 | 原八组及版本序列保持逐字节不变，新增场景使用第三个独立合成项目 | 原测试和新增测试均未加入默认测试入口 |
| 可复核证据 | 首轮两套虽全绿，覆盖仍被主控否决 | 独立上下文先设计后看源码；四个最终独立运行及四个主控新副本均通过 | 保留首轮否决、红结果、过程偏差和最终证据，不把绿结果直接等同验收 |

## 最终文件

| 文件 | bytes | SHA256 |
| --- | ---: | --- |
| `test/runtime-onboarding-journey.test.js` | 44408 | `a5ae4bcbbada6db121795825def0beebf1cae9554b0be553bd4c93051f973b07` |
| `test/runtime-onboarding-journey-acceptance.test.js` | 38986 | `4d3bce627885eaca5dce01bee5b1f7152770a8b38499f4436d9e63f4d273810b` |

R1 只修改上述两个测试。`docs/testing.md` 的首轮说明保留，R1 未再改动；产品源码、package、旧测试及固定包不变。

## 执行结果

下表每个最终副本仅含干净 package 和两份指定测试文件；每次只执行其中一个精确文件，使用新建中文/空格项目根、私有 TMP 和四个约定 NODE 环境键移除。不运行默认全量、目录发现、glob、安装或下载。

| 阶段 | Node | 候选 | 独立测试 |
| --- | --- | --- | --- |
| 独立验收 | 22.13.0 | 10/10 | 10/10 |
| 独立验收 | 26.13.1 | 10/10 | 10/10 |
| 主控新副本 | 22.13.0 | 10/10 | 10/10 |
| 主控新副本 | 26.13.1 | 10/10 | 10/10 |

每次 TAP 10 = **1 父 + 9 子**，fail/cancel/skip/todo 均为 0。候选每次 346 条内部 CLI 命令，其中 19 次预期拒绝；独立测试每次 388 条，其中 20 次预期拒绝。重复执行和父测试不累加成新增需求或独立业务场景。

实现者另有双 Node 候选绿结果。实际实现/独立上下文均为 `openai-codex/gpt-5.6-sol`，正常 stop、未 aborted、无提供方重试；分别核对 30 / 40 组工具起止。主控核对 113 个受保护公开文件、51 个固定包文件及最终副本哈希。

## 过程偏差与纠正

- 首轮两套 9/9 不构成覆盖验收：三项覆盖否决保留，R1 不追认首轮已通过。
- 实现者保留环境打印的失败 shell 命令、误写 fact.status 的红夹具、rg 不可用错误；独立者保留 optional 文本默认值及 history 规范化预期的两次红夹具。均未改产品或删弱断言来换取绿色结果。
- 首轮出现过提供方/模型环境元数据打印；R1 又发生继承环境输出进入日志。两者不能混同。原件及权限保护保留；有限本地检查后，用户明确表示该值不需要并要求继续。恢复阶段没有继续检查/展示该值，也不据此宣称绝对无泄露或排除了历史外部可见性。
- 主控早期及收尾记录中的“全文已可见阅读”声明不能仅凭恢复摘要、readChunks 或哈希证明；不以这些声明追认审查顺序。此次提交前，已在当前工具结果中分别按九个连续小块读完候选 1–1285 行、独立测试 1–1018 行，内容实际可见；两文件哈希未变，未发现新的阻塞问题。本次可核对的补读发生在 revision80 的 done 入库之后，不能写成首次入库前完成。原阅读声明、顺序偏差、`FINAL-CHECK.json` 和 `FINAL-ACCEPTANCE.json` 均保留；机器证据核验与源码阅读证据须区分，补充记录见本地 `h1-pi-20261204/delivery/SOURCE-REVIEW.md`。
- 独立 DESIGNED 中预想的动态 history 字段未用于最终预期；最终使用稳定已知字段构造完整对象。其 single-test-copy 文字与实际契约允许的两文件副本存在差异，实际仍只调用单一精确文件。
- 首轮回执检查器的 records/commands 结构纠错、恢复阶段路径纠错等仍留在相应原始证据中，不伪称全过程无误。

## 本地证据

根：`.pm/reports/c3-runtime-review-fix-20261204/`，不上传或随技能包分发。

- `main/resume-003/FINAL-ACCEPTANCE.json`：当时有限验收及保护哈希复核；其中阅读声明另受上述提交前纠正约束。
- `main/resume-003/SOURCE-READING-CORRECTION.md`：早期声明和执行顺序偏差的明确纠正。
- `main/resume-003/IMPLEMENTER-GATE.json`、`TESTER-GATE.json`：生命周期、文件范围及回执检查。实现者核对 1679 份流/840 份回执，独立者含红结果核对 3688 份流/1844 份回执；已知事件 stdout 未重新打开。
- `main/final-runs/node{22,26}-{candidate,independent}/`：四次主控 SOURCES、COMMANDS、RESULT 及原始流；核对 2952 份流、1468 份内部回执。
- `implementer/`、`tester/`：各自冻结任务、设计/报告、正常终态、最终及红运行证据。
- 首轮 `.pm/reports/c3-runtime-20261204/main/REVIEW-FINDINGS.json` 保持原字节。

## 不包含

不证明真实用户 runtime 确认、模型可用性、认证、实际调度、pi 技能加载、跨会话恢复或跨平台宿主能力。本次夹具为 0.5/unknown；runtime v1 阈值仍只接受 0.5，0.7 及额外次数字段被拒绝。70%/同 session 最多五次压缩策略未实现。文件范围与私有权限不是 OS 沙箱。

H1 真实 pi 加载与新上下文恢复尚未执行，须按后续正式契约推进。工作量未确认，不能给整体百分比。上述验收阶段未提交、推送、打包或发布；后续提交推送依据新的明确用户授权，不追认为验收时已交付。没有视觉改造，截图不适用。
