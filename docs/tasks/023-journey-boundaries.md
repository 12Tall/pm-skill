# T023 / IMPR-C1：补齐核心旅程负向边界

## 来源、状态与范围

用户在本轮明确答复“按你的推荐做”，承接主控建议的 **C1 → C3 → H1** 顺序。本文件只冻结第一项C1；后两项在各自任务包就绪后继续，不复用历史worker额度。实时状态从本项目SQLite读取。

- 目标：补齐T019-COVERAGE-001列明的遗漏，验证已交付项目CLI的拒绝行为及拒绝后的完整数据/审计不变性。
- 相关需求：R002/R004/R006/R009/R015/R016–R019/R023；已登记节点IMPR-C1。自然语言歧义、产品缺陷或需扩大范围时报告，不代替用户作决定。
- 被测产品固定为`dist/pm-skill-8b47fe6/pm-skill/`，源提交`8b47fe621ba18d36e3f253bf504157db1e636a43`。不执行开发树的候选CLI/store。
- 原旅程测试`test/skill-journey-acceptance.test.js`保持不变，基准SHA256为`511df1cc5d781824a98add21d15b7b90ea74f4f84e4e440f8f718d4318d34536`。原T019/C2结果和限制保留；本轮不是重写历史验收。
- 无产品实现变更、依赖安装、npm入口变更、真实数据库访问、runtime/工作量确认、宿主功能实现、旧阻塞重试或Git提交/推送/发布。T002的5/3点仍待答。

## 执行前验收定义

1. planned节点缺少acceptance时分别尝试in_progress和done，后者提供evidence以隔离拒绝原因；也验证合法acceptance后的正向对照。
2. 节点具备acceptance/evidence但关联未答问题时，done仍被拒绝；有效合成user答复后的对照可完成。
3. confirmed事实错误引用observation、observed错误引用user分别拒绝；正向confirmed/observed/proposed的完整key/value/certainty/inputId以及来源input的id/kind/text/source逐字段核对，使用短文本避免brief截断混淆。
4. 叶子已done但仅有未确认权重候选时，直接查询progress，检查missing_weights、三个完整总量字段为null、诊断ID数组及known计数；合成user确认后检查ready及完整字段。覆盖empty、取消排除和scope_conflict的完整总量/诊断字段，不用已知部分计算整体百分比。
5. 对上述拒绝及中途失败、stale批次，比较失败前后的info（含revision/更新时间）、tree、brief、next、相关workload/progress和**完整history条目/changes**；确保先成功执行的同批操作亦回滚、失败没有审计。测试夹具不超过history/brief单页限额，或显式分页。
6. 原旅程测试的配置门禁必须动态执行：两个变量均缺、各缺一个、相对/未规范化路径、缺失bundle、bundle缺CLI、既存root、root等于bundle/cwd、fresh root位于bundle内。均用全新合成目录/哨兵，不让被拒绝路径意外成为默认项目。断言非零失败且无新增项目/数据库，保留每个子进程回执。已存在root优先命中时不能宣称另一个重叠分支也被隔离验证；不扩展为所有路径攻击、符号链接竞态或OS沙箱验收。
7. 每个新套件在Linux x64精确Node22.13.0和26.13.1、各自全新的中文空格合成根执行，零skip；原旅程也在新根回归。不得把父测试数量、重复运行或历史套件计数相加成不同覆盖场景。

所有user、确认、验收证据及点数夹具必须标为`SYNTHETIC TEST ONLY`，不是真实用户批准。若产品不符合契约，保留红例/说明，不改产品或弱化断言。

## 分工、接口与读写范围

主控负责计划、来源登记、干净基准、复核和验收。两个新的`openai-codex/gpt-5.6-sol`上下文按实现→正常终态与文件范围核对→独立测试顺序运行；每个最多1190秒任务加10秒终止清理，一次启动，无提供方重试、模型切换或递归派工。终止不是暂停。

- 实现者公开仅可新增`test/skill-journey-boundaries.test.js`、定点更新`docs/testing.md`；私有仅写`.pm/reports/c1-boundaries-20261204/implementer/`。
- 独立测试者公开仅可新增`test/skill-journey-boundaries-acceptance.test.js`；私有仅写`.pm/reports/c1-boundaries-20261204/tester/`。先基于契约写DESIGNED.md，再读候选；不读实现者对话/私有报告，不改实现测试/旧断言。
- 两者可读本契约、主控提供的最小来源摘要、公开项目/工作量契约和T019/T021报告、固定包及干净原旅程测试；不得读取真实`.pm/project.sqlite`、其他会话、凭据或旧私有证据。实际模型认证由宿主正常处理，不打印密钥或环境值。
- 主控可写本契约、`docs/reports/023-journey-boundaries.md`、本轮`.pm/reports/c1-boundaries-20261204/`与明确的项目CLI原子批次。主控不代写测试。
- 文件范围是协作约定，不是操作系统沙箱。现有脏代码、候选、固定dist包、旧测试及旧证据均保护。

新测试沿用`PM_SKILL_BUNDLE`（固定干净包的规范绝对路径）和`PM_JOURNEY_ROOT`（父目录已存在、根尚不存在的规范绝对路径）。各文件单独运行、使用不同根，不依赖执行顺序。测试仅调用已审查包的CLI，不直接读写SQL。动态配置反例调用同一干净副本内原旅程文件；拒绝只针对合成夹具，不针对真实项目、HOME或系统根。

## 验收命令与交接

Node路径：`/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`和`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`。由主控先测版本并验证固定包运行文件与Git对象一致。

在每次新建的干净测试副本中，以对应Node执行下列显式文件（变量由runner设置，每条命令使用不同的新root）：

```sh
node --test --test-reporter=tap test/skill-journey-boundaries.test.js
node --test --test-reporter=tap test/skill-journey-boundaries-acceptance.test.js
node --test --test-reporter=tap test/skill-journey-acceptance.test.js
```

实现阶段独立文件尚未存在，必须标not_run。普通命令20秒、测试/CLI命令120秒，spawnSync的timeout单位为毫秒；bash工具timeout单位为秒。所有外层和新测试内部子命令保存binary/args/cwd/version/timeout/duration/exit/signal/error、原始stdout/stderr及字节/SHA；不打印继承的环境值，只列删除的Node注入/警告变量名。各运行TMPDIR/TMP/TEMP指向自身合成目录。不运行npm test、测试发现或旧候选套件，不下载工具。

每个worker输出PLAN或DESIGNED、REPORT.md、RESULT.json、命令索引与原始流。RESULT至少含ready、实际覆盖/未测项、最终文件大小/SHA、两Node结果、失败及纠正记录、发现/阻塞；文件哈希和自报不等于最终验收。夹具错误允许同一上下文先保存红结果与旧文件再修正；不得删除失败证据。

主控核对实际模型、最终message/agent_settled/进程状态、工具起止、文件范围、完整候选内容及命令证据；在新副本双Node复跑后才更新C1。失败只阻塞受影响范围；C3/H1不存在冲突时可另行规划，但不跳过其执行前置。交付提供“改进点→前→后→证据/限制”；本次无视觉界面改造，截图不适用。未获新的Git交付许可，不提交或发布。
