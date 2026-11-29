# T-004：最低 Node 版本兼容性验收

状态：主控已验收，Linux x64的Node22.13.0与26.13.1均全量107/107、独立6/6、中文空格副本107/107。首次Node22为91/97、修复后首次107仍有测试时序证据缺口，补强后再通过；历史未改写。见[验收报告](../reports/004-node-compatibility.md)。属于已登记的RISK-NODE-VERSION闭环，不新增未经确认的业务规则。

## 已确认事实与目标

- R-009/R-012/R-013：确定性JavaScript/Node实现，核心不绑定pi；R-003要求跟踪问题和风险。
- `package.json`声明Node `>=22.13.0`；T-003仅在Linux x64、Node26.13.1验证97/97，最低版本此前未实测。
- 用户U-015“继续”允许推进已有计划，不确认其他任务权重或runtime配置。
- T-003四个叶子的5/3/1/1点已由U-014确认；本任务不修改其范围/状态/权重。

目标：实际运行Node22.13.0与当前26.13.1的兼容矩阵，验证原生SQLite、公共API和CLI协议；发现差异先保留失败证据，再决定修复，不用修改旧测试、提高最低版本或静音所有warning冒充通过。

## 范围与执行边界

- 主智能体规划、准备本地测试运行时、维护真实计划与文档、最终验收；独立sol上下文负责测试。若需实现修复，再分派另一sol上下文，不让测试者修改实现。
- 只测试Linux x64下这两个精确版本；通过不代表所有Node版本、系统或宿主已经验证。
- 优先使用现有安装；若最低版本不存在，可在忽略目录取得官方HTTPS发行包并核对官方SHA-256清单，仅保留隔离测试所需可执行文件。不改全局Node、PATH、pi设置或项目依赖。
- 记录清单来源及实际校验摘要；HTTPS校验和核对不冒充独立签名验证。下载/运行环境不可用时报告阻塞，不能标记兼容成功。
- 子任务禁止联网、安装依赖、读密钥、写真实项目库、修改旧测试、git commit/push或再派子任务。限制是协作约定，不是OS沙箱。
- 所有业务数据/合成批准只写临时项目；带中文/空格路径，结束清理，子进程设置超时。未确认的真实runtime继续pending。

## Plan：验收要求

1. 明确记录两个实际`process.version`、SQLite版本、OS/架构与执行路径；不把PATH中的默认版本当成目标版本。
2. 先运行原97项测试且不改断言。清除本次子进程继承的Node静音/重定向warning选项后再跑；记录各版本实际通过/失败/取消/跳过数。不得打印其余环境变量或凭据。
3. 独立探针覆盖两套CLI及seed：help不加载SQLite；成功stdout为单行JSON，失败有结构化error与非零退出码；捕获原始stderr，区分原生SQLite实验性提示与业务错误。
4. 直接库API与CLI差异分开报告。可用额外诊断运行定位warning，但不能把人为静音后的通过当默认协议通过。
5. 验证空格/中文路径与临时项目清理；保留最低版本的失败记录。必要修复须保留既有API、数据布局、审计/确认门禁及原97项测试。
6. 修复后须在两个版本分别重跑新增独立验收与全部回归，主智能体复验后才能关闭风险。未验证的OS/宿主仍明确未知。

## 接口、读写范围与输出

- 不预先新增公共API。若发现缺陷，主智能体按实际证据冻结修复约束，再分派实现与独立复核。
- 第一轮独立测试仅可读`src/`、`test/`、`scripts/`、`config/`、`examples/`、`package.json`、相关文档和指定Node二进制；仅可写任务指定的本地报告、探针及临时目录。
- 第一轮输出：运行时来源/版本，命令与退出码，97项基线结果，CLI原始输出的本地证据路径，缺陷/阻塞列表、复现步骤及尚未覆盖范围。不要修改源代码或已存在的测试。
- 验收命令形式：`/absolute/path/to/node --test --test-reporter=tap`，以及同一可执行文件调用`src/cli.js`、`src/project-cli.js`、`scripts/seed-project.js`的合成临时项目探针。

## BUG-NODE-001修复约束（保留既有协议）

已实测：原生SQLite在Node22.13.0初始化时调用`process.emitWarning`，message为`SQLite is an experimental feature and might change at any time`，type为`ExperimentalWarning`，code/ctor均undefined。成功CLI因此stderr多2行，失败多到3行；两套CLI的help正常。直接库API业务结果与Node26一致。

工程决定：保留既有机器可读协议，不改为“消费者忽略任意warning行”；不提高最低版本，不修改原97项断言。

- 仅CLI和seed入口可在加载内建SQLite时处理上述**确切、无自定义code/ctor的提示**。其它消息/type、带code的warning、Error/选项对象等不同形态必须原样交给原处理函数；未知未来warning不得被广泛吞掉。
- 不修改核心store/validation/workload模块，不对直接库API静音；不改环境变量、不设置全局warning禁用开关、不永久删除监听器或替换处理函数。
- 建议同步预加载内建SQLite，以避免跨异步任务持有全局hook。可新增仅供CLI内部使用的`src/sqlite-cli.js`，接口`prepareSqliteCli(loadSqlite?)`：默认同步加载内建SQLite，测试可注入同步loader；返回loader结果，抛错原样传播，正常/抛错都在finally恢复原`process.emitWarning`。这不是新的项目业务公共API。
- CLI后续或help路径发出的其它warning不应消失；即使文字相同，初始化窗口外仍保持原行为。help和参数预校验不得因此提前加载SQLite或创建数据库。
- seed须保持显式项目、输入先验证、不覆盖已有库、错误码与退出码等既有行为。
- 实现仅可写`src/cli.js`、`src/project-cli.js`、`scripts/seed-project.js`、新`src/sqlite-cli.js`、新`test/node-compatibility.test.js`。
- 独立复核仅可写新`test/node-compatibility-acceptance.test.js`及指定本地报告/探针。先按本契约设计，不把实现自测当独立验收。旧六个测试文件不动。
- 新测试覆盖精确提示过滤、其它warning透传、恢复（含loader失败）、help/预校验不触发、CLI及seed正常/错误输出与直接API提示保留；实际两个Node版本默认无静音跑全量，临时中文空格副本复跑。基线`.pm/baseline-node-compatibility`不可改，红测必须真的命中CLI协议断言，不能用缺新模块导致的加载失败代替缺陷复现。

## Do / Check / Act

先记录计划和风险状态，再独立取证；发现缺陷不伪报完成，保留失败并修复/复核；最终验收、文档和真实计划更新由主智能体完成。既有六个workload子任务均已结束，不重启它们，不暂停无关任务。
