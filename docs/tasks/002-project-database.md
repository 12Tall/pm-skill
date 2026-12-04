# T-002：每项目数据库、需求与计划树（Plan）

## 目标和约束

用户 U-004 已确认每项目独立 SQLite（R-015）。实现 R-002/R-004/R-006/R-007 的基础增量：原始输入、事实、逐项澄清、计划树及代码生成的简报。保留 T-001 运行配置 API/CLI，不修改它们。

在 T-002 规划时，Q-003 进度口径尚未确认：本增量不计算百分比、不估算权重或工期。后续决定以需求基线为准，不改变本增量的已验收范围。不做风险评级、HTML、模型调度、宿主压缩适配。以下状态、字段和 `.pm/project.sqlite` 是可演进的工程约定，不伪称用户逐项指定了这些技术细节。

## 存储与隔离

- JavaScript ESM，Node 原生 sqlite/fs/crypto/test；无新依赖、无 TS/Python、核心不依赖 pi SDK。
- 调用者必须显式提供已经存在的项目目录。唯一主数据库为 `<projectDir>/.pm/project.sqlite`，不按进程 cwd 暗中选择项目，不接受任意业务 --db 路径，不建立全局注册表。
- 项目根目录可通过 realpath 规范化（根目录别名仍是同一项目）。拒绝 `.pm` 或数据库自身是符号链接，以及数据库 nlink>1 的硬链接，避免两个目录意外共用同一数据库；这是误用防护，不是 OS 安全沙箱。
- 只有 initialize 创建 `.pm`/数据库。普通打开、查询、帮助、无效参数/候选都不得隐式建库。复制整个项目或独立数据库到另一个合法项目目录后可打开，保留项目 UUID；不将绝对原始根路径硬绑到数据库。
- 自有表名前缀 `pm_project_`，单项目元数据表只有一行。独立 schema version=1，禁止降级高版本，不覆盖已有项目；其他表（包括 T-001 的 pm_runtime_*）必须原样保留。
- foreign_keys=ON、busy_timeout=5000；写入 BEGIN IMMEDIATE，事务包括整个批次、全局 revision、时间戳和完整操作审计。拒绝/失败不产生部分变更；并发 stale revision 不能覆盖他人操作。
- 多个 SELECT 组成的 tree / brief 响应必须处于同一 SQLite 读取快照，不能把旧 revision 与新版本的计数、事实或节点混合返回。

## JavaScript API（实施者和独立测试共用）

### `src/project-validation.js`

- `validateProject(value)` → 独立普通对象 `{name, objective}`：只有这两键且必填；name 1..200 字符、objective 1..4000 字符，规范化首尾空白。
- `validateBatch(value)` → 与输入无共享引用的 JSON 对象；按下面契约严格校验；未知字段、无效类型、缺必填、空白值等抛 `INVALID_ARGUMENT`，不得回显整个输入或敏感值。changes / questionIds 只接受稠密数据数组；空槽、额外自有属性、Symbol 或访问器属性必须拒绝，不能忽略后生成虚假审计。
- 允许自己添加内部 helper 导出，公共接口不依赖它们。

### `src/project-store.js`

- `projectDatabasePath(projectDir)` → 规范化根目录下的绝对 `.pm/project.sqlite`；只检查/解析，不创建任何文件。projectDir 是非空字符串，路径空白不可悄悄 trim 改名。
- `ProjectStore.initialize(projectDir, {name, objective})` → `info()` 同形对象。先验证参数再写。建立项目 UUID，revision=1，UTC ISO 时间；记录初始化审计；已建档抛 `ALREADY_INITIALIZED`，不得重置。
- `new ProjectStore(projectDir)`：只打开已初始化数据库；缺失为 `NOT_INITIALIZED`。
- `info()` → `{id, name, objective, revision, createdAt, updatedAt, dbPath}`。dbPath 仅由当前目录推导，不持久化机器绝对路径。
- `apply(batch)` → `{revision, applied}`，revision 只增加 1，applied 为 changes 数量。必须匹配当前 expectedRevision；整批成功才更新 revision 和审计。
- `input(id)` → `{id, kind, text, source}`，输入永久保留原文，不允许更新/删除；未找到抛 `NOT_FOUND`。
- `tree({rootId=null}={})` → 节点数组构成的森林；每项包含下列全部节点字段及 `children`，兄弟节点按 id 排序。指定 rootId 返回只含该根的数组和所有后代；根不存在抛 `NOT_FOUND`。不得产生重复、孤儿或循环。
- `nextQuestion()` → null 或最早创建的 open 问题 `{id, text, inputId, state, answerInputId, decision}`；只返回一个，不一次抛所有问题。
- `brief({limit=10}={})` → `{project, counts, facts, nodes, nextQuestion, truncated}`。project 包含 id/name/objective/revision；counts 至少含 inputs/facts/nodes/openQuestions/answeredQuestions/nodesByState（各状态数量，含零）。facts 按 key、nodes 按 id 排序，各截取前 limit 个；facts 含 key/value/certainty/inputId，nodes 只含 id/title/parentId/state；nextQuestion 与该方法相同。所有简报文本字段最多 240 字符，截断时 truncated=true；条目数超 limit 同样为 true。不带原始输入全文、全量审计或进度百分比；原始数据通过专门查询按需读取。
- `history({after=0, limit=20}={})` → revision 升序事件数组，事件至少含 `{revision, actor, reason, changes, createdAt}`。包含 revision=1 的初始化事件。apply 审计保存完整、规范化的 changes，可追踪每次改动；不声称已有恢复/重放工具。
- `close()`：可重复关闭；关闭后其他实例方法抛 `CLOSED`。
- limit 为整数 1..50，after 为非负安全整数，expectedRevision 为正安全整数；拒绝 null、数组或其他无效方法参数。

### 批次格式与操作

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "登记本轮需求与工作计划",
  "changes": [
    {"op":"input.add", "id":"U-001", "kind":"user", "text":"用户原话", "source":"对话第1条"},
    {"op":"node.add", "id":"P-001", "title":"整理需求", "inputId":"U-001"}
  ]
}
```

actor 是执行者标识，不是认证身份；reason 是行动摘要，不保存私有推理。changes 长度 1..200。所有操作按顺序执行，引用须已经存在（可由本批前面操作建立）。所有字段都必须在白名单内。

通用：实体 id / fact key 匹配 `[A-Za-z][A-Za-z0-9_.:-]{0,79}`；文本是字符串，空白按字段规则校验；SQL 始终使用绑定值。下面未注明可省略的字段均必填。

1. `input.add`：id、kind=`user|observation`、text（1..100000，校验非空但**原样保存包括首尾空白**）、source（1..1000）。id 重复拒绝。观察记录必须明确是 observation，不冒充用户输入。
2. `fact.set`：key、value（1..20000）、certainty=`confirmed|observed|proposed`、inputId（id 或 null）。confirmed 必须引用 kind=user 的输入；observed 必须引用 observation；proposed 可为 null 或引用存在的输入。覆盖事实仍须审计，旧来源保存在历史操作中。
3. `question.add`：id、text（1..4000）、inputId（已有输入 id）。初始 state=open，answerInputId/decision=null；问题 id 不可重复。
4. `question.answer`：id、answerInputId（必须引用 user 输入）、decision（1..4000）。只能回答 open 问题；回答后 state=answered，保留原始问题及输入关联。不得把 observation 当成人类确认。
5. `node.add`：必填 id、title（1..300）；可省略 parentId=null、description=""（<=20000）、category="general"（1..80，自定义中文允许）、state="planned"、acceptance=""（<=4000）、evidence=""（<=4000）、inputId=null、questionIds=[]。inputId 若非 null 必须存在；questionIds 为不重复的问题 id 数组（<=50），全部须存在。
6. `node.update`：id、patch。patch 是非空对象，只允许上条节点字段（id 除外）；只更新给定字段，不悄悄重置其他字段。parentId 可改实现重排；不能引用自己、形成环或孤儿。
7. `project.update`：patch 非空，允许 name/objective，以同一事务和审计更新项目基本说明。

节点 state 工程默认：`planned|in_progress|blocked|done|cancelled`。

- 对最终批次结果统一检查节点约束，便于一个批次中先记录问题、再把已有节点转 blocked 等。
- in_progress / done 的节点必须有非空 acceptance；done 还必须有非空 evidence。
- 关联的 questionIds 仍有 open 时，不得为 in_progress / done。
- done 节点的所有后代都须为 done 或 cancelled。若要重新打开其子任务，须在同一批次或之前显式重新打开该父节点，不自动偷偷修改父状态。
- 本阶段不实现节点删除、跨库移动、依赖图或百分比/工作量；parent 关系只表示计划树结构，不冒充任务依赖关系。

### 错误码

- 无效参数/形状：`INVALID_ARGUMENT`；数据库未初始化：`NOT_INITIALIZED`；已有项目：`ALREADY_INITIALIZED`。
- 不安全链接/非目录布局：`UNSAFE_PROJECT_PATH`（合法路径不存在可为 `INVALID_ARGUMENT`）。
- 缺引用/id：`NOT_FOUND`；重复实体：`CONFLICT`；revision 不匹配：`STALE_REVISION`。
- 来源角色、回答状态、完成证据、未决问题或后代状态违反规则：`INVALID_STATE`。
- 形成计划树环：`TREE_CYCLE`；未来 schema：`UNSUPPORTED_SCHEMA_VERSION`；已关闭：`CLOSED`。
- 所有上述错误要稳定且不回显原始输入。数据库低层异常可以保留稳定 code，但不得吞错伪报成功。

## CLI 与演示脚本

`node src/project-cli.js <command> --project ROOT ...`。严格拒绝未知/继承属性伪命令、未知/重复/缺值参数、多余位置参数；成功一行 JSON，失败 stderr JSON `{error:{code,message}}` + 非零退出。帮助不要加载 sqlite。保留既有 src/cli.js。

- `init --project ROOT --name NAME --objective TEXT`
- `info --project ROOT`
- `apply --project ROOT --file JSON`：先读文件并 validateBatch，再打开数据库。
- `input --project ROOT --id ID`
- `tree --project ROOT [--root ID]`
- `next --project ROOT`
- `brief --project ROOT [--limit N]`
- `history --project ROOT [--after N] [--limit N]`
- `--help` / `help`

`node scripts/seed-project.js --project ROOT`：读取主智能体提供的 `examples/pm-skill-project.json`（格式 `{project:{name,objective}, batch:{...}}`），先全部校验，再 initialize 和 apply。不覆盖已有项目；脚本用于演示，不声称 init+apply 跨两个事务整体原子，也不用于真实数据迁移。输出一行 brief；拒绝任意未知选项。项目位置必须显式指定。

## 分工与验收

### 实现子智能体（sol）

- 读：AGENTS.md、docs/requirements.md、本任务、示例 JSON；可参考现有 runtime 模块，但不得修改。

> 归档注：以上为原任务的历史只读清单，不是重新执行授权。`docs/requirements.md`全文现保存为本机输入`O-REQ-SOURCE-6D2C54BAE13A`；[查询方式及无本库克隆的使用边界](../../README.md#本项目自管理)。原接口、命令与验收要求不变，当前计划读取数据库。

- 只可写：`src/project-validation.js`、`src/project-store.js`、`src/project-cli.js`、`scripts/seed-project.js`、`test/project-store.test.js`。
- `examples/pm-skill-project.json`、文档和技能由主智能体写，不得修改；独立测试由另一上下文写。
- 验收：自己测试、CLI 临时项目烟测、`npm test`（独立测试可能稍后出现，遇失败按契约修复，不能改独立测试）。

### 独立测试子智能体（sol，test-first）

- 可独立从契约先编写测试，与实现并行；只有在实现文件完成后才可把实际运行结果作为最终结论。
- 只可写：`test/project-acceptance.test.js`、`.pm/reviews/project-db-test.md`。
- 读取需求和本任务；写针对公共 API/CLI 的黑盒测试，不修改实现或契约。实现文件尚未出现时报告“待实现后复跑”，不虚报测试通过。
- 验收重点：两项目物理隔离、查询不建库、参数预校验、符号/硬链接拒绝、复制迁移、runtime 共库无损、原文保真与不可覆盖、用户/观察来源区分、澄清顺序与回答限制、计划树重排和环、完成证据/问题/后代门禁、全批原子性、审计回滚、stale revision、多连接/进程竞争、简报确定性/截断/无百分比、CLI/种子脚本退出码、未知字段不泄露值、未来 schema 保护。
- 所有测试临时目录与子进程必须回收；并发测试有超时。数据库 fault injection 仅用于验证事务，需要说明。

主智能体复跑全部测试、验证示例，再迁入本项目的真实基线；不以子智能体自报替代验收。不提交本地数据库、会话或生成日志，不对未实现能力作完成声明。
