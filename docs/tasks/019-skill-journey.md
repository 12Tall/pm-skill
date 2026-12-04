# T019：干净技能包的独立合成使用流程验证

## 已确认事实 / 本次授权

用户直接答复“允许”，所回答的问题是：启动1个新的sol独立测试上下文，最多20分钟，仅用新建合成SQLite验证“建档→需求澄清→计划→工作量→进度”；不访问真实项目库、不重试旧任务。

本次唯一被测版本是T018产物`dist/pm-skill-8b47fe6/pm-skill/`，源提交`8b47fe621ba18d36e3f253bf504157db1e636a43`。当前开发树的同名源码含未验收修改，不作为被测产品。T005、HP001、T012/U045、T016门禁不变。本次测试数据中的user输入、验收、点数只是假定场景，不是现实项目的批准。

## 工程方案（执行前验收定义）

用`openai-codex/gpt-5.6-sol`一个新独立上下文，先依据包内公开协议写DESIGNED.md，再读所需源码/执行命令，编写可复用的JS CLI端到端测试。没有产品实现/修复任务，不启动第二个上下文。预算1190秒执行加最多10秒清理；无自动提供方重试、换模型、递归派工、旧额度复用。

须覆盖以下使用维度，组数由独立测试者设计，不将维度数冒充测试数：

1. 显式选择被管理项目，技能目录与项目目录不同；中文空格路径。
2. help/未建档查询不创建库；init建档和重复init不覆盖。
3. 两个全新合成项目相互独立；重启CLI后身份/数据/revision保持。
4. 带首尾空白的合成原话、来源以及confirmed/observed/proposed事实保留与类型门禁。
5. 多个待答问题依次返回一个；仅user来源可回答；未答时禁止相关任务启动/完成。
6. 分类父子计划、局部tree、实际acceptance/evidence记录门禁。
7. 一次成功批次仅增一次revision；中途失败原子回滚，stale拒绝且无副作用。
8. 叶子点数先提案后确认，未确认不得计权；拒绝非user确认与非叶子提案。
9. 有权重但未完成不得计入完成；父级仅汇总，done必须具有验收和证据。
10. 用明确合成的2点done/3点未done得到2/5/40%，不是本仓库进度；随后可验证范围内100%。
11. 缺权重、empty、取消叶子、取消祖先冲突不伪报完整百分比。
12. scope变更导致确认失效；恢复旧文字不能恢复批准；更换候选/撤销行为至少一个回归。
13. brief/next/原话/局部tree/history恢复链与有界/truncated标记，不能把摘要当完整事实。
14. 精确Node22.13.0和26.13.1各执行同一最终测试文件，保存真实CLI退出码、JSON与stderr；成功和预期拒绝分开。

不运行runtime配置CLI、seed或旧测试套件，不验证专门台账、HTML、模型调度、宿主加载/暂停或严格50%。其未测状态保持明确。

## 读写范围、接口与输出

- Worker只读：本任务、`AGENTS.md`、`docs/requirements.md`、主控给定BEFORE.json，以及T018的MANIFEST.json/已打包文档；DESIGNED落盘前不读src/test，不执行产品命令。设计完成后只读包内src/package；不读旧测试或其他worker证据。

> 归档注：以上为原任务的历史只读清单，不是重新执行授权。`docs/requirements.md`全文现保存为本机输入`O-REQ-SOURCE-6D2C54BAE13A`；[查询方式及无本库克隆的使用边界](../../README.md#本项目自管理)。原接口、命令与验收要求不变，当前计划读取数据库。

- Worker唯一公开可写文件：`test/skill-journey-acceptance.test.js`。
- Worker私有可写根：`.pm/reports/skill-journey-test/`，包括全新合成项目、测试批次、命令原始流、DESIGNED.md、runner、COMMANDS.json、REPORT.md和RESULT.json。不向/tmp、技能包、真实.pm库、其他历史目录写入，不删除证据。测试不采用os.tmpdir()。
- 主控可写：本任务、`docs/reports/019-skill-journey.md`、`.pm/reports/skill-journey-main/`及`.pm/runs/skill-journey-test.*`；核验后可在主控根下用全新合成项目复跑同一测试，不写产品源码或代替独立测试设计。
- 测试接口：显式环境变量`PM_SKILL_BUNDLE`指向被测包、`PM_JOURNEY_ROOT`指向尚不存在的合成测试根；缺失配置必须拒绝或明确skip，不得默认当前项目。矩阵要求零skip。运行根须全新，保留失败现场。
- 显式测试命令：`<精确Node> --test --test-reporter=tap test/skill-journey-acceptance.test.js`，cwd为仓库，两个变量由测量runner显式设置。只测试新文件，不能通配发现。
- Node路径：`.pm/tools/node-v22.13.0/bin/node`与`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`；首个为仓库下的既有工具，不读取其他.pm内容。
- 每个子命令（含测试内CLI）保留binary/args/cwd/版本/timeout/时长/exit/signal/error及stdout/stderr原始字节和SHA。先测版本，语法检查不是运行测试。普通命令20秒、产品命令120秒、批量bash最多300秒；spawnSync timeout以毫秒计。环境只删除四个Node警告/注入变量，不全局静音、不打印环境值。

RESULT.json至少给出完成状态、被测源提交、最终测试文件SHA、两版本真实组数和pass/fail/skip、命令记录/设计/报告路径、发现与未测范围；不是产品接受或身份认证。最小交接即可，不使用T016候选协议或新增治理模块。

## 阻塞与主控验收

发现产品问题：记录可复现步骤/实际与预期/影响，不改产品、不弱化断言；其余独立场景可继续。夹具自身错误可在同一上下文更正，但先保留旧文件与红结果，说明更正原因。拦截、超时或权限不足保留现场并报告，不自动重启。协作路径限制不是操作系统沙箱；终止不是安全暂停。

主控将核对真实终态/模型记录、设计顺序、全部工具作用域、最终测试内容及原始命令证据，确认包/其他公开文件/旧门禁未变后再复跑双Node。只对本次已执行范围给出结论；不将绿TAP或正常退出等同于整技能/宿主验收。当前计划不预报成功，不同步真实SQLite，不push/merge/发布。通过后可沿用既有U043范围进行主控审查后的精确本地提交；不混入T018或其他候选文件。
