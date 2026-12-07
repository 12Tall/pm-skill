# T016：实现与独立验收交接声明 v1

> **后续（2026-12-08）：** 复核与收尾见[T052](052-handoff-declaration-finish.md)。

## 授权与目标

U055当前原话“好的”，明确同意gpt-5.6-sol实现一次、正常完成且主控门禁通过后独立测试一次，各最多20分钟，仅合成数据，不接宿主/数据库，失败不自动重试。U056在准备期间说“继续”，只延续原范围，不增加次数。两编号为文档标签，数据库同步DEFERRED。

依照已交付的[T015唯一设计契约](../designs/015-handoff-declaration.md)与[32项未来验收规格](015-handoff-declaration.md)，实现三个纯数据API；不修改契约或T013依赖。关联R004/R006/R007/R008/R009/R011/R012/R013/R028/R029/R033。精确字段、限额、理由为既有工程契约，不冒称用户逐字指定。

## 范围和分工

- 实现：新的`openai-codex/gpt-5.6-sol`上下文，只写`src/handoff-declaration.js`、`test/handoff-declaration.test.js`、`docs/handoff-declaration.md`及专属本地证据根。
- 独立测试：同模型另一个新上下文，先交付DESIGNED再看候选，只写`test/handoff-declaration-acceptance.test.js`及专属证据根，不改源码/自测/指南。
- 主控：执行包、基线、审计、补充验收和限定交付；本轮公开写入只本任务和[报告](../reports/016-handoff-declaration.md)，不得代写产品修复或独立结论。
- 核心仅可导入已交付的`./evidence-inventory.js`两个函数，不导入pi SDK或旧受阻模块。冻结契约的全部输入/错误/关系规则、40个本地诊断、14类T013诊断和所有固定false边界保持。
- 不运行npm test、通配发现、任何旧套件或旧一次性脚本；不访问SQLite（包括合成）、业务UX、真实宿主集成、网络安装、私有会话或密钥。开发模型请求不等于产品宿主能力。

## 执行、门禁和证据

每角色只有一个1190秒执行+最多10秒清理的新额度；独立额度以实现正常终态与完整主控门禁为前提。不递归派工、不自动重试/换模型/降安全设置，不挪用T005、HP001、T012/U045等旧额度。

新开发启动器固定Node26.13.1和已安装pi1.7.0 CLI，使用无持久会话、关闭扩展/MCP等资源的JSON模式。私有启动目录仅设置本次重试关闭并承接既有compaction配置；仓库根/全局配置不改。工具按绝对仓库路径运行。作用域是合作约束，不是OS沙箱；offline不代表模型请求离线，配置也不证明严格50%或跨宿主行为。

主控先保护89个既有非忽略文件和1675个选定历史绑定，再冻结任务包/交接格式/执行版本；不是全ignored库存。每轮原始命令流记录binary/args/cwd/version、正确超时单位、时长、exit/signal/error、字节和SHA。初次失败、负门禁、修正前文件与未测项必须保留，不能以最终绿色覆盖。

首次交接由主控独立字面检查和完整内容审计，不允许新模块自我签发产品验收。必须核对实际provider/model、最终assistant stop、非aborted的agent_settled、进程/tool/队列/重试/预算、设计顺序、文件范围、全部八个artifact及清单覆盖。OS0、READY、PASS或绿计数任一个均不充分。JSONL只按LF分割；工具按toolCallId/parentToolCallId关联，不读取thinking/signature或私有会话。

## 明确验收命令

每二进制先`--version`，语法用`--check`。仅执行如下新产品测试，不把T015的32行表算成已通过测试：

```text
/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node => v22.13.0
/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node => v26.13.1
NODE --test --test-reporter=tap test/handoff-declaration.test.js
NODE --test --test-reporter=tap test/handoff-declaration-acceptance.test.js
NODE --test --test-reporter=tap test/handoff-declaration.test.js test/handoff-declaration-acceptance.test.js
```

实现只跑自测；独立和主控跑明确的独立/联合/最小副本矩阵，主控另有纯数据边界验收。副本恰好package.json、T013 source和本轮source/self/independent五文件，置于各自新证据根`中文 空格`下；前后校验字节/hash，只清理自己创建的文件和空目录。普通工具20秒、单产品命令120秒、批次300秒；bash用秒，spawnSync用毫秒。仅清理四个约定Node选项/警告环境变量，不打印其值。

## 完成与阻塞

所有技术、独立交接、主控验收与范围门禁通过后，依U043/R033只审查并本地提交这六个新公开文件；不push或伪造merge。旧脏改动/候选与封存保持。异常只阻塞受影响阶段，保留现场，报告具体已做/未做；结束/取消不是已暂停，不追加自动修复额度。

T005、HP001、T012/U045继续受原负门禁限制；T007、根入口、真实数据库/权重/runtime/UX、观察器/身份认证/生命周期/调度及pi→Claude Code适配不在本轮验收范围。历史阅读完整性不由hash或本轮阅读倒填证明。

## 当前门禁与产品交付方向

实现一次已正常结束，source/self/指南保留为未验收候选。授权目录外的固定临时文件写入触发`T016-SCOPE-001`；完整主控门禁未通过，独立上下文未启动。另保留主控检查器白名单误报，不能把该观察器失败说成源码缺陷。详见本任务报告。结束不是暂停，不追加次数，也不自动提交此候选。

U057原话“所以你为啥不更新当前的项目文件，反而去更新.pm。毕竟最后我是要得到一个技能，也就是这个项目的、”，U058答复“ok”，确认收尾后以SKILL.md、README.md及使用流程为交付重点；.pm只是本地辅助证据。不取消本候选/旧门禁，不把尚未接受能力暴露为可用功能。
