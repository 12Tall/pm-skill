# T022 / IMPR-D3 第一切片：离线改进对比生成器

状态：**离线切片已限定验收；D3保持in_progress，未发布。** 以下契约保留开工冻结内容；结果见[验收报告](../reports/022-improvement-preview.md)。本轮用户直接输入“继续”，主控选择在C2完成后推进D3的离线文字预览；不是用户逐字段指定以下工程接口，也不是push、runner或release许可。

## 已确认事实、工程选择、待后续确定

- 需求来自[T020历史范围](https://github.com/12Tall/pm-skill/blob/6e35fbe8aadfd542a22e4d4497358e3dc1d42077/docs/tasks/020-improvement-preview-nightly.md)的D3-R1/R2/R3/R4及[技能交付规则](../../SKILL.md)：逐项前后list、适用截图；已验收功能改进推送main后nightly，纯文档只出说明。这个规则不重问。
- C2已在`7f1dc9f2d3603ad378e04eaae4e533a6a5c19443`交付；开工前真实库核对为revision47、D3 planned（历史起点；本轮结果见文末）。旧T005/HP001/T012/U045/T016负门禁保留。
- 本轮工程选择：先提供可实际运行的本地JSON→Markdown/JSON命令，只读取用户明确指定的输入文件、只写stdout。无Git调用、图片扫描、打包、数据库、网络、安装、工作流、发布或业务UX调用。
- 截图本轮仅渲染已审阅输入中声明的公开相对引用及版本/哈希/场景信息，不读取图片、不核验图片存在/内容/真实性；此限度必须出现在输出中。不是完整D3-R2或D3验收。
- 未来另定：Git对象/证据/图片实际绑定、包装格式与白名单、runner/权限/预算、标签/并发/重入/部分上传与远端回读。当前不生成workflow，不因本切片通过把D3置done。

## 固定输入与输出契约（工程v1）

纯模块`src/improvement-preview.js`仅导出`createImprovementPreview(value)`，确定性、无I/O/时间/随机/环境读取、不修改输入。有效数据返回下述对象；无效数据抛带`code`的Error（`INVALID_ARGUMENT`）；完整有效但acceptance为pending/rejected时抛`NOT_ACCEPTED`，不生成宣称完成的预览。

输入是闭合对象，以下字段全部必需，不接受多余字段：

```text
schemaVersion: 1
taskId: ID
title: text(1..200)
synthetic: boolean
changeType: "functional" | "documentation"
baseCommit: lowercase SHA1(40) | null
headCommit: lowercase SHA1(40)
baselineReason: null | text(1..1000)
acceptance: {status:"accepted"|"pending"|"rejected", evidence: publicRef[1..8]}
items: item[1..50]
screenshots: {status:"not_applicable"|"missing"|"provided", reason:null|text(1..1000), pairs:pair[0..8]}
item: {id:ID, point:text(1..200), before:null|text(1..2000), after:text(1..2000), evidence:publicRef[1..8], limitations:text(1..500)[0..8]}
pair: {id:ID, caption:text(1..500), before:image, after:image}
image: {path:imageRef, commit:SHA1, sha256:lowercase hex(64), context:text(1..1000)}
```

- ID为`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`的完整字符串（不接受尾换行）；items/pairs内ID各自唯一。SHA完整匹配，不接受大写/缩写/尾换行。
- text为非空、无首尾空白的单行Unicode字符串，长度以JS UTF-16单元计；拒绝C0/DEL、U+2028/U+2029和未配对surrogate，不改写/规范化原文。全部字符串值累计最多60000 UTF-16单元，重复出现也计数。
- 普通或null原型own-enumerable-data对象；数组为标准Array.prototype、dense、无额外属性；拒绝访问器、symbol、隐藏属性、exotic对象。不承诺对恶意Proxy无副作用。闭合有限层级检查不能对深层畸形输入产生原生栈溢出。
- `publicRef`长度1..300：仅`README.md`、`SKILL.md`或`docs/`下`.md`、`test/`下`.js`的规范相对路径。`imageRef`仅`docs/images/`下`.png/.jpg/.jpeg/.webp`。允许中文/内部空格；禁止绝对路径、反斜线、冒号、百分号、查询/fragment、空段、`.`/`..`、任意以`.`开头的段、首尾空白/控制字符。只是文本引用，不解析符号链接、不读取目标。每个evidence数组禁止重复。
- 有base时必须不同于head，baselineReason=null、每个before为非空text；无base时baselineReason为非空text、全部before=null，明确显示基准缺失，不捏造改进前。
- screenshots为not_applicable/missing时reason非空、pairs为空；provided时reason=null、pairs非空、base非空，所有before.commit等于base、after.commit等于head；所有图片path在pairs中唯一。每侧context分别展示，不推断两个截图环境相同。
- 输出固定结构：`{contract:"pm.improvement-preview", version:1, input:<detached canonical input>, verification:{acceptance:"declared_only",commits:"not_checked",evidence:"not_read",screenshots:"not_read"}, publication:{status:"not_run",reason:"offline_preview_only"}, markdown:<string>}`。
- canonical input按上表字段顺序新建；items/pairs按原始ID的UTF-16顺序排序，evidence按原始路径同样排序；limitations顺序保留，不使用locale排序。等价对象key顺序和items/pairs/evidence排列不改变输出；输入和输出无可变引用共享。
- Markdown必须有任务/title、synthetic醒目标记（true时）、base/head及缺基准理由、声明型验收与未核验说明、changeType、逐项“改进点→改进前→改进后→证据/限制”的list、独立截图状态/理由或前后引用+版本/哈希/context，以及明确未打包/未发布。不把字符串accepted当真实性/授权核验，也不凭后缀推断功能/文档类型。
- 人工文本以安全纯文本显示，转义Markdown结构和原始HTML，不允许输入注入图片/链接/标题/表格；引用只由受限路径构造，路径各段URL编码。不得拼接shell或执行输入。此渲染器不声称通用HTML sanitizer/浏览器安全审计。

## CLI

```sh
<exact-node> scripts/improvement-preview.js --input /normalized/absolute/input.json --format markdown
<exact-node> scripts/improvement-preview.js --input /normalized/absolute/input.json --format json
<exact-node> scripts/improvement-preview.js --help
```

两个参数都必需且仅一次；拒绝多余参数/位置参数/隐式stdin或cwd发现，help仅单独使用且不读取输入。输入为显式规范绝对路径的常规文件，拒绝末端symlink、硬链接和目录；父目录别名/竞态不承诺OS沙箱防护。最多262144字节，读取也须有界；fatal UTF-8、拒绝BOM、JSON.parse语义（重复JSON key采用最后一个值，不声称额外重复key检测）。成功stdout完整Markdown或上述JSON加换行、exit0；输入或未验收错误stdout为空、exit1，stderr一行JSON `{error:{code,message}}`；I/O错误为IO_ERROR，消息不回显输入内容/敏感路径，不输出栈。核心模块不import pi SDK。

## 分工、文件范围与执行门禁

- 主控：规划、审查、独立门禁、验收、真实项目状态及精确本地交付；不修产品或代写独立测试。
- 实现sol：仅写`src/improvement-preview.js`、`scripts/improvement-preview.js`、`test/improvement-preview.test.js`、`docs/improvement-preview.md`、`examples/improvement-preview.json`和自己的新证据根。示例明确SYNTHETIC TEST ONLY，使用虚构版本和公开引用，不含实际项目数据。
- 独立sol：主控确认实现完成后一个新上下文；先写DESIGNED再读候选；仅写`test/improvement-preview-acceptance.test.js`和自己的新证据根，不修实现。
- 主控公共文档范围：本任务、对应`docs/reports/022-improvement-preview.md`、README、改进计划及T020；本轮总公共范围11文件，不改package、旧测试/源码、固定dist或宿主配置。
- 两个新上下文各一次，1190秒任务+最多10秒终止清理；无提供方重试、降级、递归派工或旧额度复用。遇提供方/范围/产品阻塞保留现场，不以kill冒充暂停。50%策略由宿主承担，未证实的执行能力仍unknown。
- 全部产品运行在以`7f1dc9f`为基准的新干净副本，仅叠加本轮允许文件；不运行脏工作区代码，不读取真实库/认证/其他会话，不联网/安装/发布。新证据、cache与TMPDIR/TMP/TEMP只在各自根下；不删除证据或无关路径。

## 验收（Plan）

精确Node路径沿用T021：`.pm/tools/node-v22.13.0/bin/node`与`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`，必须先实测版本；不需要npm。

每个Node分别：源码/CLI/新测试语法、自测、独立、联合；中文/空格副本；示例CLI两格式和help；前后list/确定性/非变异/缺基准/三种截图状态/绑定不匹配/未验收/闭合结构/上限边界/文本转义/受限路径/CLI参数与UTF8/BOM/大小/末端symlink硬链接/不写输入等。主控仅在完整版本/命令/范围审查后于新目录重复已交付测试及CLI流程；不临时扩大产品范围。

普通元数据/语法≤20秒、产品≤120秒、单次外层bash≤300秒。保存实际binary/argv/cwd/version、timeout、duration、exit/signal/error和原始stdout/stderr字节/SHA；本轮自有CLI子进程也须逐条持久化回执，不能仅留外层TAP。Node运行器内部基础设施未逐进程测量时明确范围，不声称全进程树审计。

输出PLAN或DESIGNED、行动摘要、COMMANDS、REPORT、RESULT及最终交付文件哈希；保留首次失败/修正/未运行，不输出内部思维链。主控确认限定接受后才审查11文件的实际差异并精确本地提交；不push/触发Actions/release。D3只能记录这一切片结果，不能关闭整个D3或其他任务；不新增/确认权重。

## 本轮结果（Do / Check / Act）

- 两个独立的sol上下文正常结束；独立设计先于候选读取，未追加worker或提供方重试。原开工任务SHA256为`f7f123afc915cf5f6ed6fbfce35ae52c39defc0e8c480835c55249880db4b344`；此处结果追加不改写该历史绑定。
- 独立修正后与主控：Node22.13.0/26.13.1各自测20/20、独立16/16、联合36/36，示例两格式与help通过。主控22条外层命令、200条自有CLI子进程回执已核对；不是全进程树或整产品验收。
- 保留实现初测19→20、失败编辑与回执限制，以及独立非ASCII ID夹具造成的四次首轮失败；仅修正测试夹具，产品未改。阅读截断与后续复读时序另作追加限定，不宣称完整历史内容审计。
- 47→48登记真实“继续”及工程方案并启动D3；48→49新增观察`O-D3-PREVIEW-ACCEPTED`并仅更新D3.evidence。D3仍in_progress，其他61节点、旧负门禁、schema/runtime/权重保留。
- 实际Git/证据/截图核验、浏览器、包装、workflow、nightly、安装及固定dist刷新均不在本次验收；没有push或调用Actions/runners。完整前后list与限制见[报告](../reports/022-improvement-preview.md)。
