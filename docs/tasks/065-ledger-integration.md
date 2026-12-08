# T-065：把问题/风险台账并入当前版本

来源：`U-LEDGER-FINISH`；计划项`T-005`。接口与规则以[T-005冻结契约](005-issue-risk-ledger.md)为准；它的“旧107项”“八个文件”“运行版本路径”和职责段落是当时的安排，以本契约为准。

```
wip/ledger候选 ─► 解决冲突 ─► 修LEDGER-GENCOL ─► 接入备份、追踪、结构升级 ─► 文档 ─► 验收
```

候选代码已放入实现目录；`src/project-store.js` `src/project-cli.js` `src/project-validation.js`里可能留有冲突标记，须全部解决，两边的功能都保留。

## 必须做到

| 项 | 规则 |
| --- | --- |
| T-005契约 | 第1–5节与第6节第1–5、7条全部成立 |
| LEDGER-GENCOL | 三个台账表多出任何列（含虚拟与存储的生成列、隐藏列）→`INVALID_STATE`；用`PRAGMA table_xinfo` |
| 一致快照 | 构造器、`apply`、`record`、`records`的检查与读取各在同一事务里；新加的依赖、负责人、收件扩展不得移出事务 |
| 现有功能 | 没有台账的项目：所有现有API、CLI输出和数据库内容不变；读取不建台账表 |
| 已打开的旧连接 | 结构升级（T-064）后`record` `records`也报`UNSUPPORTED_SCHEMA_VERSION` |
| 同批次混用 | `ledger.*`可与`input` `fact` `question` `node` `workload` `dependency` `owner` `intake`操作同批；任一失败全部回滚，含首次建表 |
| 备份 | `backup` `check` `restore`认识台账：完整的可备份、检查、恢复并继续写；损坏→`INVALID_BACKUP`；未来版本→`UNSUPPORTED_SCHEMA_VERSION`；前缀规则同T-005第4节 |
| 追踪 | `trace-cli.js input`与`unused`把台账对来源的使用算作使用；输出形状不变。若现有历史分析已经覆盖，只加测试 |
| 其它读取者 | HTML、甘特、树形表格、预测、基线对比、证据核验在有台账的项目上照常工作，不显示台账 |
| `brief` `tree` `progress` | 不增加台账字段，不把台账计入点数 |
| 帮助 | `project-cli.js --help`增加`record` `records` |

## 文档

| 文件 | 内容 |
| --- | --- |
| `docs/ledger.md` | 改写为以图表为主：何时记问题、何时记风险、写入、查询、关闭、与任务的关系、边界。写明：来源须真实；关闭须有结论与依据，智能体不得自行编造；关闭后只读；旧版本技能不认识台账，混用时不保证规则 |
| `SKILL.md` `README.md` | 台账从“不可用/候选”移到可用，加入口与按需读取行；每轮流程里说明：用户提出问题或风险时先存原话，再登记台账 |
| `docs/backup.md` `docs/project-database.md` `docs/trace.md` | 只改与台账有关之处；没有则不改 |
| `docs/html-demo.md` | 历史说明，不改 |

有上下级的数据优先用树形表格。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/ledger.js` `src/project-store.js` `src/project-cli.js` `src/project-validation.js` `src/project-backup.js` `src/trace.js` `test/ledger.test.js` `test/ledger-integration.test.js` 上节列出的文档；已有测试中与本契约直接冲突的期望值（如帮助文字、README的候选说明）只改冲突处 |
| 独立测试 | `test/ledger-integration-acceptance.test.js`：本契约“必须做到”各行，用公开API与CLI |
| 已有的独立测试 | `test/ledger-acceptance.test.js`的26组保留；只可改与当前版本直接冲突的夹具，不得删除或放宽断言 |

只用合成临时项目，不打开任何真实项目库。
