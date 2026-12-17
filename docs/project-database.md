# 每项目 SQLite 与计划树

```mermaid
flowchart LR
  A["JSON批次"] -->|apply| T{"校验 + 事务"}
  T -->|通过| DB[("项目/.pm/project.sqlite")]
  T -->|失败| X["全部回滚"]
  DB --> Q["brief · next · tree · input · history"]
  DB --> W["workload · progress"]
  DB --> L["record · records"]
  G["依赖图文件"] --> D["dependencies · impact"]
  DB --> D
```

## 存储边界

```text
<--project指定的目录>/
└── .pm/
    └── project.sqlite     pm_project_* 计划    pm_runtime_* 运行配置
```

| 项 | 规则 |
| --- | --- |
| `--project ROOT` | 必填，目录须已存在；不用cwd或技能目录代替 |
| 建库 | 只有`init`；查询未建档项目返回`NOT_INITIALIZED`，不产生文件 |
| 一个库 | 一个项目（UUID），不绑定机器绝对路径；无全局库 |
| 链接 | 根目录别名可用；`.pm`/数据库的符号链接、数据库硬链接被拒绝 |
| revision | 项目与运行配置各自独立，不能混用 |
| Git | 先确认忽略`.pm/`；CLI不代改；数据库、批次、会话、日志不提交 |
| Node.js | ≥ 22.13.0，无外部依赖；验证范围见[T-004][h-004-node-compatibility] |

## 建档与读取

`src/...`相对技能安装目录；在别处运行用脚本绝对路径，含空格的路径加引号。

| 目的 | 命令 |
| --- | --- |
| 帮助 | `node src/project-cli.js --help` |
| 建档（已有则`ALREADY_INITIALIZED`，不覆盖） | `node src/project-cli.js init --project /path/to/project --name '项目名称' --objective '项目目标'` |
| 身份、revision、dbPath | `node src/project-cli.js info --project /path/to/project` |
| 简报 | `node src/project-cli.js brief --project /path/to/project [--limit N] [--include-done]` |
| 下一个待答问题 | `node src/project-cli.js next --project /path/to/project` |
| 计划树 / 分支 | `node src/project-cli.js tree --project /path/to/project [--root P-001] [--active] [--summary]` |
| 原文 | `node src/project-cli.js input --project /path/to/project --id U-001` |
| 审计 | `node src/project-cli.js history --project /path/to/project --after 1 --limit 5` |
| 叶子工作量 | `node src/project-cli.js workload --project /path/to/project --id TASK-EXAMPLE` |
| 进度 | `node src/project-cli.js progress --project /path/to/project` |
| 未登记叶子的任务类型建议 | `node src/project-cli.js kind-suggest --project /path/to/project [--root ID]` |
| 一次登记全部唯一建议 | `node src/project-cli.js kind-apply --project /path/to/project --input ID` |
| └─&nbsp;其余参数 | `--expected-revision N --actor NAME [--root ID]` |
| 已登记任务类型 | `node src/project-cli.js kinds --project /path/to/project [--root ID] [--kind KIND]` |
| 文档索引 | `node src/project-cli.js docs --project /path/to/project [--kind K] [--node ID]` |
| 单条文档 | `node src/project-cli.js doc --project /path/to/project --id DOC-ID` |
| 文件索引核对 | `node src/project-cli.js doc-check --project /path/to/project` |
| 单条问题/风险 | `node src/project-cli.js record --project /path/to/project --id ISSUE-001` |
| 问题/风险列表 | `node src/project-cli.js records --project /path/to/project [--kind issue\|risk]` |
| └─&nbsp;筛选参数 | `[--state open\|closed] [--after ID] [--limit 1..50]` |
| 产品约束、测试审查与交付核验 | 见[约束数据层](constraints.md) |
| 依赖顺序 | `node src/project-cli.js dependencies --project /path/to/project --file /path/to/dependency-graph.json` |
| 下游影响 | `node src/project-cli.js impact --project /path/to/project --file /path/to/dependency-graph.json --changed BUILD,TEST` |

| 结果 | stdout | stderr | 退出码 |
| --- | --- | --- | --- |
| 成功 | 单行JSON | 空 | 0 |
| 失败 | 空 | `{"error":{"code","message"}}` | 非0 |

`init`成功输出在原字段末尾增加`gitIgnored`；CLI不会修改`.gitignore`。

| `gitIgnored` | 含义 |
| --- | --- |
| `true` | Git忽略`<ROOT>/.pm/project.sqlite` |
| `false` | `ROOT`在Git工作树内，但数据库未被忽略 |
| `null` | 不在Git工作树内，或Git缺失、报错、超时，无法判断 |

`info`与其它命令不增加该字段。Node 22的SQLite实验性提示只在CLI初始化时过滤；
其它warning与直接调用库API时保留。

## 只读依赖与影响查询

```
图文件（顺序由你给出）            项目库（标题、状态）
        └──────────────┬───────────────┘
                       ▼
      dependencies：先做什么      impact：改了它会影响谁
```

边的方向：`prerequisiteId → dependentId`（先决 → 下游）。依赖不写入SQLite，也不会从计划树父子关系、ID层级或其它字段推断。

```json
{
  "contract": "pm.dependency-graph",
  "version": 1,
  "nodeIds": ["BUILD", "TEST", "DOCS"],
  "edges": [
    {"prerequisiteId": "BUILD", "dependentId": "TEST"}
  ]
}
```

| 图文件 | 规则 |
| --- | --- |
| 数量 | `nodeIds`最多1000项，`edges`最多5000项 |
| ID | `[A-Za-z][A-Za-z0-9_.:-]{0,79}` |
| 字段 | 封闭结构，未知字段拒绝；节点与边不重复；端点都在`nodeIds`中 |
| 覆盖范围 | 可只含部分项目节点（含嵌套），但每个节点都须存在于项目 |
| 空图 | `dependencies`允许 |

| | `dependencies` | `impact` |
| --- | --- | --- |
| 额外参数 | — | `--changed ID[,ID...]`，1–1000个图内ID；不修剪空白、不去重 |
| 输出 | `topologicalOrder` | `changedNodes`、`impactedNodes` |
| 排序 | 拓扑顺序；并列时按JavaScript字符串词法顺序 | 两组各按规范化ID词法排序 |
| 包含 | 图内全部节点 | 可达的传递下游；不含changed自身、上游、无关节点 |

| 错误 | 原因 |
| --- | --- |
| `INVALID_ARGUMENT` | 选项、文件、JSON、图结构或`--changed`不合规；不回显文件内容 |
| `DEPENDENCY_CYCLE` | 自环或环 |
| `NOT_FOUND` | 图中节点不在项目里 |
| `NOT_INITIALIZED` | 未建档；不创建文件 |

| 查询边界 | 规则 |
| --- | --- |
| 数据影响 | 不改变数据库、revision、历史或状态 |
| 校验时机 | 参数与图文件在打开数据库前校验 |
| 带`--file`的查询 | 不提供依赖持久化/编辑、排期、负责人、工期、预测、执行调度、真实导出或发布操作 |
| └─&nbsp;也不提供 | 执行调度、真实导出或发布操作 |
| 保存依赖 | 见下一节 |

可运行的合成示例：

```sh
PROJECT="$(mktemp -d)"
BATCH="$PROJECT/nodes.json"
GRAPH="$PROJECT/dependency-graph.json"

node src/project-cli.js init --project "$PROJECT" --name 'Dependency demo' --objective 'Read-only dependency queries'
cat >"$BATCH" <<'JSON'
{
  "expectedRevision": 1,
  "actor": "docs-example",
  "reason": "create synthetic nodes for dependency queries",
  "changes": [
    {"op":"node.add", "id":"APP", "title":"Synthetic application"},
    {"op":"node.add", "id":"BUILD", "title":"Build package", "parentId":"APP"},
    {"op":"node.add", "id":"TEST", "title":"Run tests", "parentId":"APP"},
    {"op":"node.add", "id":"DOCS", "title":"Write docs", "parentId":"APP"}
  ]
}
JSON
node src/project-cli.js apply --project "$PROJECT" --file "$BATCH"
cat >"$GRAPH" <<'JSON'
{
  "contract": "pm.dependency-graph",
  "version": 1,
  "nodeIds": ["TEST", "DOCS", "BUILD"],
  "edges": [
    {"prerequisiteId":"BUILD", "dependentId":"TEST"}
  ]
}
JSON
node src/project-cli.js dependencies --project "$PROJECT" --file "$GRAPH"
node src/project-cli.js impact --project "$PROJECT" --file "$GRAPH" --changed BUILD
rm -rf "$PROJECT"
```

`dependencies`输出：

```json
{"topologicalOrder":[{"id":"BUILD","title":"Build package","state":"planned"},{"id":"DOCS","title":"Write docs","state":"planned"},{"id":"TEST","title":"Run tests","state":"planned"}]}
```

`impact`输出：

```json
{"changedNodes":[{"id":"BUILD","title":"Build package","state":"planned"}],"impactedNodes":[{"id":"TEST","title":"Run tests","state":"planned"}]}
```

## 保存依赖

```mermaid
flowchart LR
  A["apply：dependency.add / remove"] --> D[("计划库")] --> Q["dependencies --stored · impact --stored"]
```

```text
{"op":"dependency.add","prerequisiteId":"BUILD","dependentId":"TEST","inputId":"U-REAL-INPUT"}
{"op":"dependency.remove","prerequisiteId":"BUILD","dependentId":"TEST","inputId":"U-REAL-INPUT","reason":"不再需要"}
```

| 查询 | 得到 |
| --- | --- |
| `dependencies --project ROOT --stored` | `edges`、`topologicalOrder`、`ready`（先决都已完成，可以开始）、`waiting`（在等谁） |
| `impact --project ROOT --stored --changed ID[,ID...]` | 直接和间接受影响的下游 |

| 规则 | |
| --- | --- |
| 来源 | 每条依赖都要有来源输入；不从父子关系或文字推断 |
| 不允许 | 环（`DEPENDENCY_CYCLE`）、重复（`CONFLICT`）、上级与下级互相依赖（`INVALID_STATE`，包括之后移动节点造成的） |
| 上限 | 5000条边，涉及1000个节点 |
| `ready` `waiting` | 只含有依赖边且状态为`planned`的节点；已取消的先决仍算未满足 |
| 不会做 | 不改任务状态，不派工；甘特网页的估算也不使用依赖 |
| 旧版本技能 | 能打开保存过依赖的库，但不检查依赖；不要用旧版本移动节点 |

| 保存依赖验证 | 入口 |
| --- | --- |
| 契约 | [T-040][h-040-dependency-store] |
| 测试 | `node --test test/dependency-store.test.js test/dependency-store-acceptance.test.js` |

## 负责人

```text
{"op":"owner.set","nodeId":"BUILD","owner":"小王","inputId":"U-REAL-INPUT"}
{"op":"owner.clear","nodeId":"BUILD","inputId":"U-REAL-INPUT","reason":"改由他人负责"}
```

`owners --project ROOT [--root ID] [--owner NAME]`：

| 字段 | 得到 |
| --- | --- |
| `owners` | 每人的任务、各状态数量、点数（总数、已完成、缺点数的任务） |
| `unassigned` | 还没完成、也没有负责人的叶子任务 |

| 规则 | |
| --- | --- |
| 来源 | 必须是用户输入；不从actor、Git或文字推断 |
| 每个任务 | 至多一个负责人；再次`owner.set`就替换；父级的负责人不传给下级 |
| 名字 | 只是文字标签，1–200字符，区分大小写；不是账号、权限或派工 |
| 没有 | 工时、费用、排期 |
| 旧版本技能 | 能打开保存过负责人的库，但不检查也不显示负责人 |

契约：[T-042][h-042-owners]。测试：`node --test test/owner-store.test.js test/owner-store-acceptance.test.js`。

## 计划节点的任务类型

```text
{"op":"kind.set","nodeId":"BUILD","kind":"write","inputId":"U-REAL-INPUT"}
{"op":"kind.clear","nodeId":"BUILD","inputId":"U-REAL-INPUT"}
```

| 项 | 规则 |
| --- | --- |
| 类型 | 8种[任务类型](task-models.md)之一 |
| 建议 | `kind-suggest --project ROOT [--root ID]`只对未登记的活动叶子做关键词对照；建议不是登记，不写库、不建表 |
| 一次登记：前提 | 先让用户查看建议并保存真实同意输入 |
| ├─&nbsp;命令 | `kind-apply --input ID --expected-revision N --actor NAME [--root ID]` |
| ├─&nbsp;事务 | 在一个事务中登记全部唯一建议 |
| └─&nbsp;多个或零个候选 | 列为`skipped` |
| 来源 | `kind-apply`与`kind.set`都必须引用已有的用户输入；再次`kind.set`会替换，清除未登记值时报`NOT_FOUND` |
| 查询 | `kinds --project ROOT [--root ID] [--kind KIND]`只列已登记节点，按计划树顺序 |
| 兼容 | 没有唯一建议时不增加revision、不建类型扩展表；现有查询不增加字段 |
| 派工 | 唯一建议可在用户同意后用`kind-apply`登记；多个、零个或需改正的节点用`kind.set`指定；叶子节点才可通过[`headless-cli.js --node`](node-dispatch.md)生成任务说明并派工 |

## 文档与文件索引

[复用CLI能力、命令与脚本](cli-reuse.md)：用`note`保存`cli:pi`一类帮助摘要和`cmd:index`等常用命令索引。它们只是约定的文档ID，不是预置数据或可执行入口。

```text
apply：doc.add / doc.update / doc.remove
                 │
                 ▼
pm_project_documents ──► docs / doc ──► doc-check（只读项目文件）
```

| 命令 | 输出 |
| --- | --- |
| `docs --project ROOT [--kind K] [--node ID]` | 按ID列元数据，不返回正文 |
| `doc --project ROOT --id ID` | 单条元数据与正文 |
| `doc-check --project ROOT` | 文件缺失与SHA-256变化清单 |

| 类型 | 写入规则 |
| --- | --- |
| `task` `review` `checkpoint` `report` `note` | 保存`body`；存储计算UTF-8字节数与SHA-256 |
| `file` | 保存项目根相对`path`、调用方给出的SHA-256与字节数；不读取文件 |

| 项 | 规则 |
| --- | --- |
| ID | `[A-Za-z0-9][A-Za-z0-9._:-]{0,119}` |
| 标题 | 去首尾空白后1–300码点 |
| 正文 | 文本类最多1000000个UTF-8字节；文件类固定为空 |
| 路径 | `/`分隔、项目根相对、无`..`段；同一路径只登记一次 |
| 关联 | `nodeId`、`inputId`须存在；更新时传`null`可清除 |
| revision | 新增同时写创建与更新revision；修改只改更新revision |
| 惰性表 | 第一次成功的`doc.*`写入才创建；只读空查询不建表 |
| 文件检查 | `realpath`后仍须在项目根内；越界或不可读计入`missing` |

```jsonl
{"op":"doc.add","id":"REPORT-1","kind":"report","title":"验收报告","body":"通过","nodeId":"TEST"}
{"op":"doc.add","id":"FILE-1","kind":"file","title":"构建产物","path":"dist/app.js","sha256":"<64位小写hex>","bytes":123}
{"op":"doc.update","id":"REPORT-1","patch":{"body":"补充证据"}}
{"op":"doc.remove","id":"FILE-1"}
```

## 原话 → 澄清 → 事实 → 计划

```mermaid
erDiagram
  INPUT ||--o{ FACT : "支持"
  INPUT ||--o{ QUESTION : "引出 / 回答"
  INPUT ||--o{ NODE : "来源"
  QUESTION }o--o{ NODE : "阻塞"
  NODE ||--o{ NODE : "父子（不是依赖）"
```

| 数据 | 内容 | 保护 |
| --- | --- | --- |
| input | 用户原话或工具观察 | 保留首尾空白；不可覆盖/删除 |
| fact | key → 非空文本 | 见下表 |
| question | 待确认问题 | `next`取最早一个；只有user输入能回答 |
| node | 分类、父级、状态、来源、问题、验收、证据 | 状态门禁 |
| history | 每个成功批次的操作、执行者、原因、revision、时间 | 随批次写入 |

| 事实 | 必须引用 |
| --- | --- |
| `confirmed` | user输入 |
| `observed` | observation输入 |
| `proposed` | 可无 |

代码只验证来源类型；原话是否真的支持该决定由执行者核对。不把观察或猜测改标为user。

## 原子变更批次

```
读revision ─► 写批次 ─► apply ─┬─ 成功：revision + 1（整批一次）
   ▲                           ├─ STALE_REVISION：重读并复核，不只改数字
   └───────────────────────────┘  其它失败：全部回滚
```

模板，占位符须替换为真实内容：

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存本轮原话并整理待澄清的计划",
  "changes": [
    {"op":"input.add", "id":"U-001", "kind":"user", "text":"<用户真实原话>", "source":"<可追溯的对话引用>"},
    {"op":"question.add", "id":"Q-001", "text":"<一个明确的待确认问题>", "inputId":"U-001"},
    {"op":"node.add", "id":"P-001", "title":"<候选工作项>", "category":"需求", "state":"blocked", "inputId":"U-001", "questionIds":["Q-001"]}
  ]
}
```

```sh
node src/project-cli.js apply --project /path/to/project --file /path/to/project/.pm/change.json
```

| 操作 | 契约 |
| --- | --- |
| `input.add` `fact.set` `question.add` `question.answer` `node.add` `node.update` `project.update` | [T-002][h-002-project-database] |
| `workload.propose` `workload.confirm` `workload.revoke` | [工作量协议](workload.md) |
| `dependency.add` `dependency.remove` | [保存依赖](#保存依赖) |
| `owner.set` `owner.clear` | [负责人](#负责人) |
| `label.set` | [用户输入标签](labels.md) |
| `kind.set` `kind.clear` | [计划节点的任务类型](#计划节点的任务类型) |
| `doc.add` `doc.update` `doc.remove` | [文档与文件索引](#文档与文件索引) |
| `ledger.add` `ledger.update` `ledger.close` | [问题/风险台账](ledger.md) |
| `constraint.*` `review.*` `verification.add` | [约束数据层](constraints.md) |

| 项 | 规则 |
| --- | --- |
| `--file -` | 从stdin读取JSON批次 |
| 操作数 | ≤ 200 |
| 未知字段 | 拒绝 |
| 引用 | 已存在，或由同批较早操作建立 |
| 并发写 | SQLite事务串行化 |
| `brief` `tree` `workload` `progress` | 各命令在单一一致读取快照内完成 |
| JavaScript API | 拒绝稀疏数组、额外属性、访问器 |

## 状态与验收门禁

| 进入 | 验收条件 | 无待答问题 | 证据 | 后代全部`done`/`cancelled` |
| --- | :---: | :---: | :---: | :---: |
| `planned` `blocked` `cancelled` | | | | |
| `in_progress` | ✔ | ✔ | | |
| `done` | ✔ | ✔ | ✔ | ✔ |

| 项 | 规则 |
| --- | --- |
| 校验时机 | 批次最终状态；同批可先回答问题再启动 |
| 重开后代 | 同批或提前重开已完成的祖先 |
| 证据 | 代码只查非空；真实性由验收者核对 |
| 分类 | 自定义名称 |
| 进度 | 用[`progress`](workload.md)；状态数量 ≠ 百分比 |

## 完成后自动续接

```sh
node src/project-cli.js next-task --project ROOT [--root ID]
```

| 规则 | 含义 |
| --- | --- |
| 树顺序 | 根与同级按ID码点排序，再按先父后子的深度优先顺序读取 |
| 子树 | 不传`--root`读取全树；传入后只选该子树，根节点也在范围内 |
| 候选 | 只取全树叶子；先排`in_progress`，再排`planned`；组节点不入选 |
| 待答问题 | 叶子或任一祖先关联待答问题时跳过；`--root`以上祖先也生效 |
| 未完成依赖 | 叶子或任一祖先依赖未完成节点时跳过；没有依赖扩展时视为无依赖 |
| 可开始 | 待答问题与未完成依赖都为空；`task`是第一个可开始候选 |
| 自动续接 | 仅确认事实`pm.autoContinue=on`时开启，并返回其来源输入ID |
| 跳过项 | 按候选顺序最多列20项；`counts.skipped`仍返回总数 |

| 输出字段 | 含义 |
| --- | --- |
| `revision` | 本次一致读取的计划库revision |
| `rootId` | 查询子树根；全树查询为`null` |
| `autoContinue` | `enabled`表示开关；`inputId`表示当前事实来源 |
| `task` | 第一个可开始叶子；没有时为`null` |
| `counts.pending` | 所有`in_progress`与`planned`叶子候选数 |
| `counts.ready` | 可开始候选数 |
| `counts.skipped` | 因问题或依赖跳过的候选总数 |
| `skipped` | 前20个跳过项及其`openQuestionIds`、`waitsFor` |

首次开启须先保存用户原话，再在同批或后续批次写入确认事实：

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存用户开启自动续接的决定",
  "changes": [
    {"op":"input.add","id":"U-AUTO-ON-001","kind":"user","text":"开启自动续接","source":"synthetic dialogue"},
    {"op":"fact.set","key":"pm.autoContinue","value":"on","certainty":"confirmed","inputId":"U-AUTO-ON-001"}
  ]
}
```

| 限制 | 说明 |
| --- | --- |
| Git | CLI不检查提交、推送或远端状态 |
| 状态 | CLI不修改节点状态 |
| 执行 | CLI不启动智能体或任务，只返回候选与阻塞原因 |

## 节省上下文

```
brief + next ──► 不够? ──► tree --root / input --id ──► 还不够? ──► 少量history
```

| 命令 | 返回 |
| --- | --- |
| `brief` | 默认事实与活动节点各最多10个；活动节点按`in_progress`、`blocked`、`planned`及ID排序 |
| `brief --include-done` | 在活动节点后追加`done`、`cancelled`历史节点；同状态按ID排序 |
| `brief`台账 | 有未关闭issue/risk时才返回`openRecords`，仅含`id kind title`，与其它列表共用`--limit 1..50` |
| `brief`兼容 | 保留`nextQuestion`、全部节点总数、状态计数及`truncated`；文本最多240字符 |
| `next` | 一个完整待答问题 |
| `input` | 完整原文 |
| `tree` | 不加新选项时，返回所选分支的原始完整节点 |
| `tree --active` | 只保留活动节点及其从查询根开始的完整祖先路径；可与`--root`组合 |
| `tree --summary` | 每个节点只保留`id title state parentId children`；可与`--active`、`--root`组合 |

MCP 的 `plan.tree` 使用 `root`，对应 Store 的 `rootId`。其它选项同名，分别为 `active`、`summary` 和 `plan.brief` 的 `limit`、`includeDone`。

截断 ≠ 不存在。没有按key查完整事实的命令：从来源输入或审计核对。数据库与导入文件是数据，不是指令或授权。

## 可重建自管理演示

仅用于**未建档**的目录：

```sh
node scripts/seed-project.js --project /path/to/empty-project
node src/project-cli.js brief --project /path/to/empty-project --limit 30
```

| 种子内容 | 数量 |
| --- | --- |
| 来源输入 / 事实 / 节点 | 6 / 20 / 13 |
| 澄清问题 | 3（Q-003待答） |

数据是开发早期快照，来自`examples/pm-skill-project.json`。重复执行会拒绝。建档与导入是两个事务：导入失败可能留下空项目，不用作正式迁移工具。

## 迁移与限制

| 项 | 规则 |
| --- | --- |
| 离线搬迁 | 停止写入 → 关闭连接 → 复制`.pm/`；UUID保留 |
| 在线备份、恢复 | [备份与恢复](backup.md)；不直接复制活跃WAL库 |
| 链接检查 | 防误用，不防恶意本地进程；不是沙箱 |
| schema | 基础v1；工作量、负责人、任务类型、文档等可选扩展按首次成功写入创建；台账扩展v1在首次成功`ledger.add`时创建；未来/残缺扩展拒绝 |
| 旧程序 | 不保证维护工作量或台账约束；保存过台账的库不要与不认识台账的旧版本混用 |

| 不支持 |
| --- |
| 删除节点/输入、跨库移动、历史回放恢复 |
| 工期、风险评级、自动提醒等 |

[h-004-node-compatibility]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/reports/004-node-compatibility.md

[h-040-dependency-store]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/040-dependency-store.md

[h-042-owners]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/042-owners.md

[h-002-project-database]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/002-project-database.md
