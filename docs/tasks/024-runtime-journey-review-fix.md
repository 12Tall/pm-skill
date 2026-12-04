# T024-R1：C3主控审查缺口的限定测试返工

## 原因、授权与状态

延续用户批准的C1→C3→H1及本项目的sol开发授权；这是原C3验收范围内的测试返工，不是提供方重试、旧阻塞任务重启或新增产品功能。状态仍由SQLite的IMPR-C3管理；未通过本契约前不标完成、不启动H1。

T024首轮两上下文均正常结束、各自双Node结果为9/9，但主控完整审查发现：

1. 两套group 3先revoke，再在group 4变更配置；没有验证**仍处于confirmed且有非空旧确认**时替换不同配置。
2. 后续变更/同配置重提只检查confirmedBy清空，没有检查confirmationEvidence和完整pending profile。
3. 项目视图不变性主要围绕runtime propose；尚未覆盖confirm/revoke/check对有业务记录项目的完整视图不干扰。

这些是测试覆盖缺口，不是已复现的产品缺陷。首轮证据保留在`.pm/reports/c3-runtime-20261204/`，不得删除或改写。原验收契约`docs/tasks/024-runtime-journey.md`继续有效，不缩减旧断言。相关需求沿用R012/R013/R014及配置声明边界。

## 必须补齐的判定

在每个测试文件中加入独立的新合成场景，建议追加一个子测试，避免改写原八组及其版本计数。两套须分别实现，不能只重跑另一套。

1. 全新项目中先用项目CLI保存标为`SYNTHETIC TEST ONLY`的user来源、confirmed事实、planned叶子及关联open问题，得到非空info/tree/brief/next/history/progress快照；不确认工作量，不直接SQL。
2. 完整候选propose→明确合成confirm→check，核对完整confirmed profile和精确审计字段。**变更前明确断言state=confirmed且旧actor/evidence非空、等于已给出的合成答复。**
3. 改变host、dispatchMode及三模型标识再propose。完整deepEqual pending profile：revision正确增加、config为新值、confirmedBy和confirmationEvidence均null；完整history保留旧项并追加精确propose项。未确认check拒绝且完整runtime/profile/history不变。
4. 合成确认新版本后，再提交相同配置；同样完整比较pending及历史，确认字段不能只查一个。再次确认/正常check，然后revoke，完整比较revoked profile与历史，并检查撤销后check拒绝。所有成功/失败仍遵守单行JSON、stderr/stdout边界和无signal/error规则。
5. 对每个runtime propose、confirm、成功check、revoke及预期失败check，分别比较前后**整个**项目info/tree/brief/next/history/progress，使用上述非空数据。先初始化runtime表，再固定这些逻辑视图；不声称SQLite物理文件完全不变。
6. 保留原八组全部有效断言及原版本混用负例。仍只用固定8b47fe6包，两个精确Node；最终两个文件分别在新干净副本运行，零skip。不能用主控脚本补写缺失的产品断言。

## 分工、一次预算与范围

主控重新登记这次工程返工范围，分别启动**两个新的**`openai-codex/gpt-5.6-sol`上下文：实现一次、独立验收一次，各1190秒+10秒终止清理；不继承首轮剩余额度、不恢复首轮会话、不自动重试提供方、不再派下级。

- 新证据根：`.pm/reports/c3-runtime-review-fix-20261204/`。
- 实现仅可定点修改`test/runtime-onboarding-journey.test.js`及自己的`implementer/`私有目录。
- 独立测试仅可定点修改`test/runtime-onboarding-journey-acceptance.test.js`及自己的`tester/`私有目录。先从本契约/公共协议写DESIGNED.md，再读两套公开候选；不得读取任何实现者或旧tester私有记录。首轮公开独立测试是待修候选，不把其结论继承为本轮独立证据。
- `docs/testing.md`、package、产品、C1/旧测试、固定dist、真实数据库、宿主设置及所有其它候选不变。主控保留首轮公开文件快照，提供干净package基准；当前候选哈希列入任务包。
- 主控仅规划、检查代码/证据、复跑和入库，不代写测试。无Git提交/推送、打包/发布。路径范围不是OS沙箱。

## 命令、证据和阻塞

沿用T024的显式PM_SKILL_BUNDLE/PM_JOURNEY_ROOT；每次新副本和含中文/空格的独立根，TMPDIR/TMP/TEMP私有。分别使用精确Node22.13.0和26.13.1，单独`node --test --test-reporter=tap test/runtime-onboarding-journey.test.js`或`test/runtime-onboarding-journey-acceptance.test.js`，不默认发现/安装/下载。

每条普通命令≤20秒，测试/CLI及外层bash≤120秒；保存完整原始流、参数、版本、超时、耗时、退出状态及字节/SHA索引。只删除四个规定的NODE变量；不打印任何环境值（包括PI_*，模型由主控事件核对）。测试和确认均为SYNTHETIC TEST ONLY，不是真实配置许可。

自己夹具失败先留红结果/旧文件后修复；产品错误或范围冲突保留现场报告blocked，不改产品、不弱化断言、不伪称暂停。输出PLAN/DESIGNED、简洁REPORT和RESULT（ready、精确覆盖、计数、哈希、回执索引、失败/限制），交主控验收。
