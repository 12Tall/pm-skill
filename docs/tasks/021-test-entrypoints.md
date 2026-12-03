# T021 / IMPR-C2：分离默认回归与显式旅程测试

状态：**默认/专项/显式旅程入口的限定验收通过，C2已在revision47闭环**。这是D3预览/nightly开发的局部前置任务，不启动Actions、release或旧阻塞任务。下列冻结规划保留其范围；原始开工文本存于本轮来源观察，工具补充与结果见文末及[验收报告](../reports/021-test-entrypoints.md)。

## 来源与范围

- 本轮压缩摘要保留用户在D3规则写入技能后要求“继续”；未读取私有会话重建来源。主控依据[T020历史范围](https://github.com/12Tall/pm-skill/blob/6e35fbe8aadfd542a22e4d4497358e3dc1d42077/docs/tasks/020-improvement-preview-nightly.md)已记录的前置条件选择C2，不把这两个字伪写为用户逐字段指定了实现方案。
- 规划时静态观察（基准版本）：`package.json`为`node --test`；已提交的旅程测试要求显式`PM_SKILL_BUNDLE`与`PM_JOURNEY_ROOT`，缺少配置会拒绝。这首先是静态入口风险；本任务的干净副本实测前，不声称已观察到新的默认回归失败。
- 固定基准：`f4bd72619b42c4cd0459071c863b65e282c056a1`。工作区含未验收源码和测试，不能直接运行工作区全量测试，也不能混入本任务交付。
- 仅分离入口、增加入口回归与文档；不修改既有核心、旅程测试、warning处理、权重/宿主协议，不扩大C1/C3的完整验收范围。

## 已冻结的本轮接口

由实现子智能体修改`package.json`的scripts，不新增依赖或运行时调度器：

1. `npm test`：`node --test --test-reporter=tap`后跟下面10个已验收文件和新的`test/test-entrypoints.test.js`；显式枚举，不使用通配符、目录发现、glob或根据环境静默增减测试。
2. `npm run test:entrypoints`：显式执行`test/test-entrypoints.test.js`与`test/test-entrypoints-acceptance.test.js`。独立测试文件由后续新上下文编写，实现阶段不得占位或伪造；该入口在文件尚未产生时如实记为未运行。
3. `npm run test:journey`：只显式执行`test/skill-journey-acceptance.test.js`，仍使用TAP报告。保留现有两个环境变量、拒绝策略与无隐式项目规则，不跳过错误或自动选cwd/临时项目。

10个既有默认回归文件：

```text
test/acceptance.test.js
test/implementation.test.js
test/project-acceptance.test.js
test/project-store.test.js
test/workload-acceptance.test.js
test/workload.test.js
test/node-compatibility-acceptance.test.js
test/node-compatibility.test.js
test/evidence-inventory-acceptance.test.js
test/evidence-inventory.test.js
```

不得修改包名称/版本/private/type/engines；不得添加pre/post生命周期脚本、shell插值、自动安装/下载、远程调用、隐式环境配置或全局warning抑制。

## 子任务与读写边界

- 主控负责规划、范围/交接核对与最终验收；实现、自测和独立测试分别交给`openai-codex/gpt-5.6-sol`两个新的限定上下文。各最多20分钟（1190秒任务＋最多10秒终止清理）；一次实现启动、一次有条件独立启动，无重试/降级/递归分派。独立上下文先记录设计再看候选。
- 实现者只写`package.json`、`test/test-entrypoints.test.js`、`docs/testing.md`及自己的新本地证据目录；独立测试者只写`test/test-entrypoints-acceptance.test.js`及自己的新证据目录。
- 读取本任务、冻结的来源/任务包、固定提交的干净源码/测试副本、已验收CLI接口与固定T018包；不得读取真实数据库、认证文件、其他会话或未授权历史日志。主控可以另用已验收核心记录本项目状态。
- 所有运行测试在新证据目录内的干净副本完成，源码来自固定Git提交，只叠加列明的候选文件。测试用SQLite与合成项目不得指向真实项目。
- 旧测试通过显式`TMPDIR`/`TMP`/`TEMP`使用各自证据目录内的新临时根；只允许既有测试清理自身临时夹具，不删除证据或无关路径。中文/空格路径也使用新副本，不使用固定`/tmp`。
- 这是协作范围，不是操作系统沙箱、认证或真正备份。宿主50%压缩仍按实际宿主配置记录，不能把配置文字当验证成功。

## 验收命令与边界

精确Node：`/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`、`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`；先实测版本。产品命令上限120秒，普通元数据20秒，外层批次不超过300秒。

- 两版本显式运行新增自测；独立阶段运行独立文件、联合入口文件、默认入口与有效配置的旅程入口。主控在交接和版本核对后以新目录复核。
- 初始工具约定（历史，后续明确补充见下）：若实际调用npm，使用对应Node分发中的`npm-cli.js`、固定该Node的PATH前缀、独立空user/global配置及本地cache，关闭更新检查并离线运行；不执行安装、认证或发布命令。
- 默认入口在缺少或已提供旅程变量时，都只执行固定回归集合；新入口测试不得递归运行自身真实默认套件，应使用独立合成夹具或其他可核对方法。
- 有效显式旅程使用固定已验收T018包与一个父目录已存在、根本身不存在的新绝对目录；两个Node各有独立根。原旅程测试不修改，不复用旧T019执行额度。
- 必测拒绝：任一配置缺失、相对路径、已存在的旅程根、直接与bundle/cwd重叠。应非零失败且不在被拒绝位置创建项目，不以skip或默认路径伪造成功。该列表不是全部路径攻击/TOCTOU或C1完整边界验收。
- 为说明前后差异，允许每Node至多一次旧默认入口实测，但只在固定11个原测试文件的干净基准副本、旅程变量为空且临时根受控时运行；不在脏工作区进行发现式测试。
- 输出真实命令、cwd、版本、timeout、耗时、exit/signal/error、原始stdout/stderr及字节/SHA绑定，保留失败与not_run。旧套件内部每个子命令没有逐项采集时明确说明；不能把外层TAP回执说成全部嵌套命令证据。

## 交接、阻塞与交付

各子任务输出自己的设计/行动摘要、实际测试结果、改动文件SHA、问题与限制和`RESULT.json`；只说明已做之事，不输出内部思维链、不自授产品接受。主控检查最终源码版本、实际命令和受保护内容后才开启下一阶段。

提供方失败、范围越界、测试失败或未知结果时保留现场，只阻塞受影响阶段；不自动复用旧worker或改用其他模型，不能用终止冒充安全暂停。T005、HP001、T012/U045、T016负门禁保持。

交付只精确本地提交本任务文件与必要入口/计划文档，提供基准→交付版本的前后list。本任务没有视觉呈现改造，采用原始命令文本证据，未生成截图；这不是对所有CLI改动一律免截图。不push、不触发CI/发布、不更新旧`dist/`包，不因C2完成就把D3自动化标为完成。

## 本轮执行补充与验收结果

- 实现与独立测试两个sol上下文均正常结束，额度已用完，无额外上下文、提供方重试或模型降级。主控只写规划、验收辅助与状态文档，没有修补产品或代写独立测试。
- Node22分发预期的npm CLI不存在，原`MODULE_NOT_FOUND`及其直接Node替代证据保留；原实现阶段的Node22 npm集成仍为not_run。独立启动前明确允许两精确Node共用**既有Node26安装中的npm11.20.0**，独立与主控分别实际运行通过；没有安装/下载，不称它为Node22自带npm。
- 主控双版本新副本：自测5/5、独立4/4、真实npm专项9/9，默认缺少/提供不可用旅程变量各173/173，合法旅程12/12（含1父项），每Node9项配置拒绝及副作用检查通过。两次旅程各77条CLI回执，63成功、14预期拒绝。
- 九项拒绝为：两变量均缺失、仅缺bundle、仅缺root、相对bundle、相对root、既存root、root等于bundle、root等于cwd、新root位于bundle内。等于既存目录命中的是既存根检查；不声称全部重叠分支均被隔离验证。
- 主控草案原多列了cwd子目录拒绝。执行前发现既有代码没有该保护，且超出本任务冻结的“直接重叠”要求，因此记录规划修正并移除这个扩大项；未修改旅程保护，也不声称cwd子目录安全边界通过。
- 独立首次4条入口测试命令和1条旅程命令失败、1项路径效果检查失败均保留；同一上下文只修独立测试方法/夹具父目录。最终哨兵按模块运行，不是最初设计的完整synthetic Node/TAP入口运行；真实npm入口另有测量。每次独立套件25个内部哨兵进程未各自持久化原始流/耗时，完整进程树审计不在本次接受结论内。
- 限定功能接受不等于全过程证据完全齐备、C1/C3、宿主或整技能通过。旧默认发现入口的可选红例、完整路径攻击/TOCTOU、安装/CI/nightly等均not_run，原失败与阅读范围限制不擦除。
- 数据仅45→46登记开工、46→47保存真实验收观察并将C2置done；其他任务、runtime、工作量、问答及旧负门禁不变。18个改进条目仍缺权重，不输出整体百分比。

使用方式见[测试指南](../testing.md)，前后list、版本绑定和完整限定结果见[本轮报告](../reports/021-test-entrypoints.md)。
