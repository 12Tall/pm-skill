# T022：离线改进对比生成器限定验收

## 结论与范围

**接受显式已审阅JSON→确定性Markdown/JSON这一离线切片；不接受完整D3或nightly发布能力。** [任务契约](../tasks/022-improvement-preview.md)来自用户“继续”及已确认的[D3历史需求与规则](https://github.com/12Tall/pm-skill/blob/6e35fbe8aadfd542a22e4d4497358e3dc1d42077/docs/tasks/020-improvement-preview-nightly.md)，字段、上限与格式是主控工程选择，不冒充用户逐字段确认。

用法与库接口见[使用指南](../improvement-preview.md)。模块导出`createImprovementPreview(value)`；CLI必须明确指定规范绝对输入路径及`markdown`或`json`，不发现cwd/stdin、不读真实项目库。示例为[SYNTHETIC TEST ONLY](../../examples/improvement-preview.json)，不是本项目真实提交或验收声明。

本次交付只涉及11个公开文件：模块、CLI、自测、独立测试、指南、示例、本任务/报告、README、改进计划及T020。`package.json`、旧源码/测试、宿主配置与固定`dist/`包不变；原工作区候选和四个历史已跟踪改动不混入提交。

## 改进前后list

比较起点为已交付C2提交`7f1dc9f2d3603ad378e04eaae4e533a6a5c19443`。改进后六个产品/测试/指南文件的字节绑定见文末；承载本报告首次新增的本地提交是这一增量的交付提交，不将父提交冒充新实现版本。

- **可运行的离线入口** → 改进前：技能已有对比规则，但没有本切片的生成器 → 改进后：纯模块及显式文件CLI输出Markdown/JSON → 证据：[源码](../../src/improvement-preview.js)、[CLI](../../scripts/improvement-preview.js)、双版本矩阵 → 限制：只处理输入声明，无Git扫描、证据读取或发布。
- **前后说明与缺基准处理** → 改进前：规则依赖人工整理 → 改进后：闭合schema校验、逐项before/after/证据/限制list；缺base要求理由且before为null，不能捏造 → 证据：[自测](../../test/improvement-preview.test.js)、[独立测试](../../test/improvement-preview-acceptance.test.js) → 限制：自然语言内容仍须人工审阅，输入accepted不证明真实验收。
- **稳定输出与受限文本** → 改进前：没有本生成器的排序/边界行为 → 改进后：原始UTF-16排序、新建分离结果、Markdown/原始HTML转义、受限引用分段编码；60000字符串单元及262144文件字节边界 → 证据：确定性、非变异、结构、路径、上限、UTF-8/BOM及CLI拒绝测试 → 限制：有限场景，不是通用HTML sanitizer或浏览器安全审计。
- **截图状态和发布边界** → 改进前：技能已有“适用截图/条件nightly”规则 → 改进后：展示not_applicable/missing/provided及每侧路径、commit、SHA256、context，固定publication=not_run → 证据：三状态与绑定测试、示例两格式输出 → 限制：图片/证据不存在也不会被实际核验；不是完整D3-R1/R2或打包/工作流实现。

## 截图说明

本次没有取得可用于真实前后比较的截图，标记**missing：适用的CLI输出对比尚未采集图像**。不使用旧HTML截图或虚构版本图片替代，也不据此宣称视觉验收。合成示例中的missing与测试中的provided仅测试声明结构；没有读取、验证或发布任何图片。未来是否提供合规、可比场景截图须按D3规则处理。

## 验证方法与实际结果

实现和独立测试分别使用一个新的`openai-codex/gpt-5.6-sol`上下文，正常模型结束和OS exit0分别核对；独立设计事件1983早于首次候选读取2010。没有增加worker、提供方重试、降级或旧额度复用。完成声明和绿色测试不直接代替主控验收。

产品只在全新最小副本运行：从固定Git提交导出`package.json`，叠加五个实现文件（6文件副本）；独立/主控再加独立测试（7文件副本）。包含中文/空格路径；不运行脏开发树、旧全套测试、npm或网络/安装。核心固定包`8b47fe6`与本次干净源`7f1dc9f`绑定不同，不互换。

精确执行文件：

- Node22：`/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`，实测`v22.13.0`。
- Node26：`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`，实测`v26.13.1`。

| 阶段（每个Node） | 自测 | 独立 | 联合 | 示例Markdown / JSON / help |
| --- | ---: | ---: | ---: | --- |
| 实现初测 | 19/19 | not_run | not_run | 通过 |
| 实现最终 | 20/20 | not_run | not_run | 通过 |
| 独立首轮（夹具错误） | 20/20 | 15/16 | 35/36 | 通过 |
| 独立修正后 | 20/20 | 16/16 | 36/36 | 通过 |
| 主控新副本 | 20/20 | 16/16 | 36/36 | 通过 |

最终独立/主控各Node四个文件语法检查通过，测试skip/cancelled/todo均0。主控每Node11个外层命令：版本1、语法4、显式自测/独立/联合3、示例两格式及help3；Markdown与JSON内markdown一致。命令结构为：

```sh
<exact-node> --check <本切片源码或测试文件>
<exact-node> --test --test-reporter=tap test/improvement-preview.test.js
<exact-node> --test --test-reporter=tap test/improvement-preview-acceptance.test.js
<exact-node> --test --test-reporter=tap test/improvement-preview.test.js test/improvement-preview-acceptance.test.js
<exact-node> scripts/improvement-preview.js --input /全新副本/examples/improvement-preview.json --format markdown
<exact-node> scripts/improvement-preview.js --input /全新副本/examples/improvement-preview.json --format json
<exact-node> scripts/improvement-preview.js --help
```

这些是已审查干净副本的命令形式，不是直接运行开发工作区或把默认测试入口改成通配的许可。

| 主控核对的证据阶段 | 实测外层命令 | 显式CLI子进程 | 限制 |
| --- | ---: | ---: | --- |
| 实现两轮 | 32 | 100 | 两条编排器自报项排除；setup未逐项实测 |
| 独立两轮 | 44 | 400（72成功、328预期拒绝） | 保留4条夹具导致的外层失败；setup/编排/finalizer未计入实测 |
| 主控矩阵 | 22 | 200（36成功、164预期拒绝） | 全部预期通过；Node测试运行器内部基础设施未逐进程测量 |

逐项核对binary/argv/cwd/版本、超时/时长/exit/signal/error与原始stdout/stderr字节/SHA。独立及主控外层采用独占新路径；自测内部仍非独占写入，只证明所查新根没有观察到复用，不证明并发/重入防护。主控外层产品上限110秒、版本/语法10秒；子CLI10秒，外层bash不超过300秒；去掉四个Node警告/注入环境变量而不打印值，不全局屏蔽warning。测试计数及重复矩阵不是唯一用户流程数、工作量或整项目百分比。

## 保留的首次失败与审查限制

- 实现首轮19/19不是最终版本的首次全绿；随后按冻结规范修正并增加至20，保留一次失败编辑。实现编排器自报及预建空流不当作父进程实测回执；其非独占原始流写入限制未被后续证据“补成合格”。
- 独立首轮用`Ä-UTF16`测试排序，违反冻结的ASCII ID规则，产品正确报`INVALID_ARGUMENT: items[2].id is not a valid ID.`。两Node的独立/联合共4条原失败保留。同一授权上下文只改为合法ID及顺序`A-FIRST/Z-LAST/a-LOWER`，使用新副本/新回执根；没有改产品、放松契约或追加提供方尝试。
- 阅读工具曾截断显示；原“读到EOF/无截断”及续接阅读时序表述均有追加限定。后续分段复读不倒填先前全文审计，不宣称完整历史内容或全进程树审计。
- 有限测试不覆盖每个分支或DESIGNED中的每项设想。未做文件系统竞态、恶意Proxy隔离、输出流故障注入、浏览器/视觉、真实Git/证据/图片核验或其他Node/系统/宿主验收。路径约定、离线参数、SHA和声明不是OS沙箱或身份认证。

## 项目记录与未完成事项

- **47→48**：保存真实输入`U-D3-PREVIEW-CONTINUE`、工程方案观察`O-D3-PREVIEW-PLAN`并将D3置in_progress。
- 主控接受离线切片后，**48→49**仅新增观察`O-D3-PREVIEW-ACCEPTED`及更新D3.evidence，**D3仍in_progress**。使用与已验收`8b47fe6`一致的核心CLI，新读UUID/revision/ID、审阅批次后单次apply并回读；其他61节点及旧行/schema/runtime/权重保留。
- 改进子树18叶子：11 planned、1 in_progress、4 blocked、2 done；全部18仍缺确认权重，完整百分比null。旧T005、HP001、T012/U045、T016负门禁不变。
- 未push、打包、调用Actions/runners、发布、安装或刷新固定dist。条件式nightly规则不重问，但实际图片/证据/Git绑定、包装格式/白名单、runner/权限/预算、并发/幂等/部分上传与远端回读仍须后续冻结实现；本切片不关闭这些工作。

本地证据位于`.pm/reports/improvement-preview-main/`、`improvement-preview-implement/`及`improvement-preview-test/`，包含独立生命周期/行为绑定、首次失败、矩阵、主控接受和结果登记；数据库、会话、原始流及日志不提交或上传。主要索引为`IMPLEMENT-EVIDENCE-CHECK.json`、`INDEPENDENT-EVIDENCE-CHECK.json`、`MAIN-ACCEPTANCE.json`、两份`READING-QUALIFICATION*.json`和`RECORD-RESULT.json`。主控接受记录SHA256：`2ef7a951d002a0701d1f74fc6588d5546bd69b51395dcfb6c1164af32d53e03f`。

## 最终候选字节绑定

这些哈希绑定实际验证的六文件；不证明真实性、授权或对历史所有内容的语义审计。本报告所属精确本地提交可由`git log --diff-filter=A -- docs/reports/022-improvement-preview.md`追溯。

| 文件 | 字节 | SHA256 |
| --- | ---: | --- |
| `src/improvement-preview.js` | 16743 | `2b2dd192ad6826bde31349029f6767aba447974c4077612e4885bcf69997a316` |
| `scripts/improvement-preview.js` | 5065 | `75d40ba9b865bfb6d2ca937e002cb0f2ec85d0050f80f9e17bf0790e2b9feba0` |
| `test/improvement-preview.test.js` | 25878 | `8f7e9dd57c820568d52de7580bfb069c06c9ac0895adebe6ccb991cce02d8e4a` |
| `test/improvement-preview-acceptance.test.js` | 24777 | `e8ab5df28645e0bc3999894c76cbadbafe227b56eeb8d1ae95d8e3e0526c1dd4` |
| `docs/improvement-preview.md` | 2936 | `1168f7cee220a95c2082e337b3a2fc01a28a7ef2ad3b413e3140cf18d5c9049f` |
| `examples/improvement-preview.json` | 1204 | `c35e94046561bcbd484421d9043ff10fd017249fd2cc5db6cb0643dce8b89584` |
