# T-005：独立问题/风险台账（冻结的最小实现契约）

Plan：Q-011由U-016确认；Q-012由U-018“OK”于revision26明确确认。此前revision25仅为验收准备，未把U-017“继续”代填为批准。**本文件冻结接口和验收，不表示功能已经实现或通过验收。**

## 1. 已确认需求与工程选择

- R-003/R-024：独立台账关联计划处理任务，台账不计点，任务仍按正式叶子权重计入进度。
- R-025：关闭单条记录必须显式填写结论和依据；任务完成不自动关闭记录。
- R-004/R-008/R-009/R-011/R-012/R-013/R-015：可追溯、逐项澄清、主控规划验收/sol分离实现测试、确定性JS、ReAct/PDCA、可移植核心、每项目SQLite。
- 原需求基线已完整归档为本机输入`O-REQ-SOURCE-6D2C54BAE13A`，见[查询说明](../../README.md#本项目自管理)；本文件的冻结技术契约保持不变。来源类型/非空文本检验不是用户身份认证，也不证明自然语言结论真实。

以下字段、枚举、命令、上限、关联方式、存储和只读关闭态是**本增量的工程选择**，不是用户逐字指定的业务需求：

- 类型issue/risk；状态open/closed；允许先登记再补关联，不能为了满足链接而虚构处理任务。
- 多对多关联已有计划节点；可引用父节点、已完成/取消节点作追溯，不使父节点获得权重，不表示批准处理工作。
- 所有写入必须有已存在的inputId（user或observation）；同批次前面的input.add可作来源。
- 关闭态在本增量只读；不提供重开、删除、改变类型。此为首版范围，不宣称用户永久禁止这些操作；需要时另行规划。
- 不提供风险评级/提醒、自动转问题、迁移旧计划、负责人/工期、自动建任务或调度；关闭不自动修改/取消关联任务，也不要求它们已经done。

## 2. 写入：沿用apply批次

沿用expectedRevision/actor/reason/changes、1..200操作、BEGIN IMMEDIATE、失败全回滚、一次revision/审计。无独立台账revision或旁路写入。三种新操作如下，除此之外未知键拒绝：

```js
{ op: 'ledger.add', id, kind, title, inputId, description, nodeIds }
{ op: 'ledger.update', id, inputId, patch: { title, description, nodeIds } }
// add中的description/nodeIds可省略；patch只写本次要修改的字段。
{ op: 'ledger.close', id, inputId, conclusion, evidence }
```

- id/inputId/nodeIds元素沿用项目ID规则：`^[A-Za-z][A-Za-z0-9_.:-]{0,79}$`；不trim ID。记录ID在台账内唯一，与计划节点ID是不同实体命名空间。
- kind严格为issue或risk。title trim后1..300字符；description trim后0..20000，add省略时为空字符串。
- nodeIds为0..100项严格dense data array，必须是有效且不重复的节点ID；add省略时[]。稀疏、访问器、额外属性/Symbol/自定义own map等拒绝且不调用getter。每个节点必须在本项目存在。
- update仅允许open记录；patch严格plain data且非空，指定nodeIds时完整替换链接，[]显式清空；没有提供的字段保留。kind/id/初始inputId/创建revision不可修改。
- close仅允许open记录；conclusion/evidence均为trim后非空字符串，分别最多4000字符，不接受JSON对象或仅空白。保存关闭来源和revision，更新最后修改来源/revision。
- add→update→close可在同批次按顺序执行，均使用本次提交revision；重复close或关闭后update拒绝。不得根据关联任务的状态自动改变台账状态，反向亦然。
- 校验、节点门禁或任一后续操作失败必须撤销所有台账/链接/来源/计划/权重变化，包含首次扩展DDL、revision及history。

## 3. 读取API（精确形状）

新增`ProjectStore.record(id)`，返回以下普通对象，缺少记录为NOT_FOUND：

```js
{
  id, kind, title, description, state,
  inputId, createdRevision, updatedRevision, updatedInputId,
  nodeIds, // ASCII/BINARY升序、无重复，完整数组
  closure // open时null；closed时以下对象
}
// closure:
{ conclusion, evidence, inputId, revision }
```

原始inputId是登记来源；updatedInputId是最后一次显式操作来源（创建时等于inputId）。多次同revision操作以顺序决定最终字段。

新增`ProjectStore.records(options = {})`：仅接受kind/state/afterId/limit。kind与state默认null表示不限，非null时分别严格为issue|risk、open|closed；afterId默认null，否则是合法ID，不必实际存在；limit默认20，正安全整数1..50。字段显式undefined、未知键、非plain data或访问器拒绝（不读getter）。返回：

```js
{
  projectId, revision,
  filters: { kind, state }, afterId, limit,
  items, // 上述record对象数组；按id的ASCII/BINARY序，id严格大于afterId
  nextAfterId // 匹配结果仍有下一页时为本页最后id，否则null
}
```

每次读取使用一致事务快照，包含项目revision、分页结果、来源/链接校验与链接读取。分页不是跨调用锁定快照；并发修改间客户端应核对revision。不能用多次单独record调用拼成混合快照。

旧库没有扩展时records返回空items/nextAfterId:null，record为NOT_FOUND；不建扩展、不改revision。close()后两方法返回CLOSED；既有brief/tree/progress/info等形状不增加台账字段。台账只出现在新查询中，简报计数仍是既有实体计数。

## 4. 可选SQLite扩展v1

基础schema及workload/runtime保持原版本和行为。仅首次成功ledger.add在原写事务内建立以下三个表：

- `pm_project_ledger_schema`：列依序id、version；唯一行id=1/version=1。
- `pm_project_ledger_records`：列依序id、kind、title、description、state、input_id、created_revision、updated_revision、updated_input_id、conclusion、evidence、closed_input_id、closed_revision。
- `pm_project_ledger_nodes`：列依序record_id、node_id，组合唯一，分别引用台账记录和项目节点。

记录id为主键；来源列引用项目inputs。使用NOT NULL/CHECK/FK/唯一约束保护正常写入。open记录四个关闭列全NULL；closed全部非NULL且内容有效。正整数创建/修改revision满足created≤updated≤当前项目revision，关闭revision等于updated，关闭来源等于updatedInputId。

constructor、initialize、每次apply（含普通计划写）、record/records均检验扩展。已打开连接不得绕过后来出现的损坏/未来版本再写入。validate阶段不得偷偷创建/修补表：

- 无相关对象→扩展不存在；完整v1→可用；有效的正整数非1版本→UNSUPPORTED_SCHEMA_VERSION。
- 缺表/未版本化/多版本行/错误列、保留前缀下的额外表或视图、非法记录或悬空/重复链接等→INVALID_STATE。
- 保留前缀`pm_project_ledger_`使用字面匹配、SQLite ASCII大小写等价，不使用LIKE下划线通配、不做Unicode小写折叠。其它表、视图、runtime/workload及数据不改动。
- 至少验证表类型、精确列、单版本行，以及记录/链接的字段、引用、唯一性和状态不变量。不宣称是任意恶意SQLite schema/trigger的安全沙箱；不承诺大数据性能。
- initialize遇到坏扩展应回滚本次基础DDL/元数据，不自动迁移它。旧版本客户端不保证维护新不变量。

实现可新增`src/ledger.js`，ProjectStore负责已有事务边界，validation负责严格输入形状，CLI负责参数及JSON输出。禁止核心import pi SDK；不改src/workload.js及runtime/SQLite CLI窄过滤实现。

## 5. 错误与CLI

形状/类型/枚举/长度/重复ID数组→INVALID_ARGUMENT；有效但缺少的记录/来源/节点→NOT_FOUND；重复记录ID→CONFLICT；非法状态转换/损坏扩展→INVALID_STATE；过期revision→STALE_REVISION。沿用CLOSED/NOT_INITIALIZED/UNSAFE_PROJECT_PATH等。多个错误同时出现不承诺新优先级；单一错误情况必须精确。失败无部分写入、不回显敏感值。

新增：

```text
node src/project-cli.js record --project ROOT --id RECORD_ID
node src/project-cli.js records --project ROOT [--kind issue|risk] [--state open|closed] [--after ID] [--limit N]
```

写入仍经apply --file；help.commands仅增添新命令。保留严格参数预验证、错误退出码、单行JSON stdout/stderr及无副作用help；不得扩大SQLite警告过滤范围/全局静音或提高engines。

## 6. 验收矩阵与职责

1. 两类型、默认值、来源/任务追溯、多对多/空链接/替换链接/同批次来源与节点；分离命名空间、带冒号的合法ID不因内部拼接而碰撞。
2. 严格输入（包括非plain对象、getter、稀疏/额外属性数组、边界、错误来源、不存在节点、重复及状态）；验证失败无写入。
3. 任务done/cancelled不关闭记录；关闭记录不改任务/正式权重；共享任务不重复计点。只有显式close且结论/依据都有效才关闭；关闭后修改/重复关闭拒绝。
4. 初次DDL及成熟扩展的回滚、同批次顺序、项目revision/单条审计、STALE_REVISION并发、future/partial/schema/row损坏保护、旧连接复检。
5. 默认/过滤/组合过滤/完整及空页/游标/排序/链接分页；WAL并发注入证明项目revision和链接来自同一快照，不靠定时猜测；异常后事务可复用。
6. 旧107项（八个文件）及runtime/workload/无关表数据不变；普通写入可与台账共存，但台账不进入计划树/分母。读取不创建扩展。
7. 两个精确Node版本上的API/CLI成功与失败、help/参数预验证、中文及空格临时项目、副本运行、隔离与清理。

实现者只修改独立任务包列出的实现/自测/说明文件；测试者先依据本契约独立设计，再看实现，不修改实现或旧八测试。主控另行复验并验收。发现契约疑义先报告，保留无关可继续部分，不自行换契约或减弱旧断言。

运行版本：Linux x64，`/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`与`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`。两者各运行旧八文件、新独立文件、`node --test --test-reporter=tap`及中文空格副本；修改JS做`node --check`，最后`git diff --check`。

克隆子进程环境并移除NODE_OPTIONS、NODE_NO_WARNINGS、NODE_REDIRECT_WARNINGS、NODE_PENDING_DEPRECATION，不打印其它环境值。suite≤120秒，普通子命令≤20秒；仅临时项目/明确合成输入，结束清理。不得写真实项目库、读密钥、联网安装依赖、改宿主/全局环境、commit/push或再委派。文件范围是协作约定，不是OS沙箱。验收不自动批准额外权重、真实runtime或其它宿主能力。
