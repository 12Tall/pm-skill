# T-007 合成 HTML 静态样稿：限定范围验收通过

> **后续（2026-12-08）：** [本样稿](../html-demo.md)仍仅为合成静态示例；真实计划数据由后来另行实现并交付的[HTML 任务视图](../html-view.md)展示；下文所列浏览器限制仍适用于该样稿。

## 当前结论

已生成可预览的[离线样稿](../../examples/readonly-demo.html)，[打开说明](../html-demo.md)。用户U-025原话`ok`批准此合成数据范围；不是正式界面验收或真实数据接入批准。

**当前：已通过主控验收，仅限合成静态样稿。**U-026原话`ok`另行授权一次最多20分钟的同模型复核。新独立上下文实际`openai-codex/gpt-5.6-sol`，369秒内正常结束，最终stop、agent_settled.aborted:false、OS exit0；建议`ACCEPT_SYNTHETIC_MOCKUP_ONLY`，无阻塞发现。主控另行复跑并核验哈希后采用此限定结论。

前一独立worker的900秒超时/exit124、无最终READY仍保留为历史事实，不改写为成功。新上下文并非自动重试或旧会话恢复；U-026授权已用完，没有循环。T-005原阻塞保持不变。此验收不是用户正式界面验收、真实数据接入批准或Git发布。

## 实现和测试历史（U-025阶段）

- 单文件HTML/CSS，无脚本、外部资源、数据库接入或写入控件；五个内置合成场景。
- 仅ready显示2/5点与40%；缺权重、空范围、范围冲突均不伪造完整百分比；页面不采集答复。
- 实现worker实际sol，正常stop、exit0、aborted:false。它的`READY.json`明确`ready:false/status:blocked`，不能只看文件名判成功。
- 实现worker结束时联合检查为7/8：独立反例期待MISSING专用错误码，但先触发全页progress数量门禁。实现未为迁就测试而放宽页面契约。
- 独立worker随后在自身范围内，仅将MISSING专项检查移到READY全局数量检查前；旧断言保留，三类反例继续存在。此后测试可通过，但worker没有完成最终审查交付。
- 独立设计写入事件1855早于首次实现读取1974；实际模型sol。主控核对了上述单块测试顺序调整，未代写测试。

## 主控复跑

本次独立审查完成后，主控在Linux x64、精确Node22.13.0与26.13.1分别复跑：

| 范围 | 结果 |
|---|---:|
| 新样稿自测 | 4/4 |
| 新独立测试文件 | 4/4 |
| 两文件联合 | 8/8 |
| 中文/空格临时副本联合 | 8/8 |
| 原仓库及中文/空格副本两新测试语法检查 | 通过 |

包含错误ready比例、缺权重伪进度和外部资源三个临时合成反例。副本仅含HTML、两测试和package.json，已清理。子进程clone环境只去除约定四个NODE变量，suite上限120秒、普通命令20秒。

原21份src/旧test/scripts/package文件哈希未变；没有运行旧152测试、任何SQLite测试或项目CLI，没有访问项目数据库。没有修改HEAD或暂存区，没有commit/push。上述8/8不与台账152相加冒称全量结果；独立审查完成另有真实模型事件与报告，不由计数推定。

新独立审查先写DESIGNED（事件981，982完成），后读候选（1063起），完整审阅四文件、两检查器局限及逐项契约。18条必需命令均通过，包括独立4/4、联合8/8及中文/空格副本的suite/语法；主控核对9个交付清单和62份原始证据的哈希。所有四候选与审查前一致。

主控最终23条命令还复跑审查者小型探针，确认三类合成变异实际发生且被其专用检测函数识别。该探针不调用原有限解析器，不能据其标签冒称原解析器拒绝；原解析器的预期错误码证据来自已执行的独立测试`assert.throws`。叶子普通命令上限20秒、suite120秒；独立批量runner另有1190秒总包装，不把批次上限混称单命令上限。

## 浏览器观察及限制

实现阶段主控曾使用已存在的Firefox161.0，以离线模式和全新临时profile打开本地文件，未安装依赖、复用用户profile或关闭浏览器安全机制。本次复核未重启浏览器；沿用同一HTML哈希对应的有限截图观察。

- 1280宽桌面截图、1280×5200全页图及390宽页首截图已查看：合成标记、页面分区、ready进度、其它状态文案和窄屏页首换行可见；未见这些截图内的明显重叠。
- 首批7张PNG均生成，但4次带fragment截图未捕获预期目标位置，不能据此认定锚点交互通过或损坏。保留原图，另取不带fragment的加高桌面截图。
- 没有实际键盘、点击展开、屏幕阅读器、全窄屏长文本、像素级对比度或其它浏览器验证；没有测量网络流量。源码无外部资源、CSP与离线启动不是全浏览器认证。

## 保留的问题与改进

1. 独立最终审查缺失已由U-026授权的新上下文补齐。保留原超时与实现ready:false，不用当前结果倒改历史。尚未实测的浏览器/辅助技术事项仍是限制，不被本次验收包装为认证。
2. 独立DESIGNED误写第四个环境变量为NODE_DISABLE_COLORS；实际clone命令使用正确NODE_PENDING_DEPRECATION。主控交接包只说“既定四个”不够明确，已在契约逐名列出，原设计记录保留。
3. 主控初次复跑沿用实现者早先7/8的预期，未先核对独立worker之后的调整，因实际4/4而失败。保留该调用方错误；修正主控期望后双版本8/8，不改产品或测试来迁就主控。

## 本地证据（不提交数据库、会话或生成日志）

`.pm/reports/html-demo-main/`包含：

- `BEFORE.json`、`decision-U025.json`、`workers-ended.json`、`worker-audit.json`
- `independent-test-edits.json`、`caller-stale-red-expectation.json`
- `checks-2026-11-30T00-08-28.630Z/verification.json`及原始输出
- `browser-2026-11-30T00-08-54.863Z/`和`browser-2026-11-30T00-11-31.948Z/`

新增证据在`.pm/reports/html-demo-review-1/`及`.pm/reports/html-demo-review-1-main/`：

- `decision-U026.json`、`BEFORE.json`、`worker-audit.json`
- 独立`DESIGNED.json`、`FINDINGS.json`、`READY.json`、`EVIDENCE-MANIFEST.json`
- 主控`checks-2026-11-30T00-34-58.535Z/verification.json`
- 主控`ACCEPTANCE.json`与`FINAL-CHECK.json`

前一报告完整副本保留为`html-demo-review-1-main/report-before-acceptance.md`。当前结果：**合成静态样稿验收通过，可本地预览；未发布到Git，不回写真实数据库计划状态，不改变台账/真实数据/权重/runtime边界。**
