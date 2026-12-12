# 结构版本升级

> 当前项目结构仍是 **v1**，目前没有第2版，`PROJECT_MIGRATIONS`为空；现在运行`upgrade`只会返回`current`，不会创建备份，也不会改数据库。

```mermaid
flowchart LR
  S[status] --> C{有已发布的新结构?}
  C -->|没有：当前状态| N[返回 current<br/>不改文件]
  C -->|将来有| A[用户明确同意<br/>关闭其它使用者]
  A --> L[锁库] --> B[备份并检查] --> M[逐步升级] --> V[外键/完整性/身份检查] --> K[提交]
  M -.失败.-> R[回滚；保留备份]
  V -.失败.-> R
```

## 命令

```sh
U=/绝对路径/pm-skill/src/schema-upgrade-cli.js
node $U status  --project /绝对路径/我的项目
node $U upgrade --project /绝对路径/我的项目
node $U upgrade --project /绝对路径/我的项目 --out /已有目录/升级前.sqlite
```

| 命令 | 当前结果 | 写入 |
| --- | --- | --- |
| `status` | `currentVersion:1`、`targetVersion:1`、`status:"current"` | 无 |
| `upgrade` | `status:"current"`、`backup:null` | 无 |
| `upgrade --out FILE` | 同上；不会创建`FILE` | 无 |

命令行不能提供升级步骤；步骤只来自已审查的技能代码。

## 将来真正升级时

| 顺序 | 用户/工具动作 |
| --- | --- |
| 1 | 工具展示目标版本、影响和恢复方案；**用户明确同意** |
| 2 | 先关闭CLI、编辑器插件和其它使用该项目的进程；虽有锁保护，主动关闭更容易判断`BUSY`与旧写者 |
| 3 | 运行`status`，再运行`upgrade`；默认备份在用户状态目录的`backups/<projectId>/` |
| 4 | 核对单行JSON：`status:"upgraded"`、`from`、`to`、`projectId`、`revision`、`backup` |
| 5 | 重新打开新版工具并读取项目；升级本身不增加revision、不写项目历史 |

## 失败与恢复

| 结果/错误 | 数据库状态 | 备份 | 下一步 |
| --- | --- | --- | --- |
| `MIGRATION_FAILED` | 正常失败会回滚到升级前结构、数据和版本 | 保留 | 查明原因；需要时用备份恢复 |
| `MIGRATION_TRANSACTION_BROKEN` | 步骤自行提交/回滚，不能保证原库已回滚 | 保留 | 停止使用原库；按错误中的`backup`恢复 |
| `BUSY` | 未升级 | 未必创建 | 关闭其它使用者后重试 |
| 进程在提交前被杀 | SQLite下次打开时恢复未提交事务 | 升级前备份保留 | 先`status`和检查备份，再决定是否重试 |
| 备份或备份检查失败 | 升级步骤未运行，锁内事务回滚 | 已成功发布的文件不会自动删除 | 修复备份问题后重试 |

恢复到v1：

```sh
B=/绝对路径/pm-skill/src/backup-cli.js
node $B check --file /升级前备份.sqlite
# 须再次获得用户对替换的明确同意，并先关闭其它使用者
node $B restore --project /绝对路径/我的项目 --file /升级前备份.sqlite --replace
```

| 已实测的v1恢复行为 | 结果 |
| --- | --- |
| 同一`projectId`的升级前v1备份 | 可`restore --replace`一个合成v2库 |
| v2整组 | 被移入`previous.dir` |
| 恢复出的v1库 | 可由`ProjectStore`继续写 |
| 不同项目 | 仍报`PROJECT_MISMATCH` |
| v2文件 | 恢复工具本身不认作可用备份 |

## 旧写者

```mermaid
sequenceDiagram
  participant O as 已打开的v1 ProjectStore
  participant U as 升级器
  participant D as SQLite
  U->>D: BEGIN IMMEDIATE
  O->>D: 写入等待锁
  U->>D: 备份、升级、COMMIT
  O->>D: 锁内检查结构版本
  D-->>O: UNSUPPORTED_SCHEMA_VERSION（不写入）
```

| 次序 | 结果 |
| --- | --- |
| v1写入先提交 | 升级在其后执行，备份与新结构包含该改动 |
| 升级先提交 | 已打开v1存储的`apply`和所有读取方法报`UNSUPPORTED_SCHEMA_VERSION` |
| v1写入在升级中到达 | 等锁；升级后报`UNSUPPORTED_SCHEMA_VERSION`，或等待超时报`BUSY`；不写入新结构 |
| 升级后才用v1代码打开 | 打开时报`UNSUPPORTED_SCHEMA_VERSION` |

## 将来增加v2的清单

- [ ] 同时修改`SCHEMA_VERSION`和新建库的建表结构。
- [ ] 在`PROJECT_MIGRATIONS`末尾增加恰好一个连续步骤：`{from, to, up, verify}`。
- [ ] 让备份、检查与恢复同时认识仍受支持的旧版和新版。
- [ ] 覆盖升级前已打开的旧写者、等待锁的旧写者和升级后新打开的旧代码。
- [ ] 用合成库演练加列、重建表、数据转换、失败回滚、WAL/非WAL、并发和进程终止。
- [ ] 只在获准的真实库**副本**上演练；不在唯一真实库上试跑。

契约：[T-064][h-064-schema-upgrade]。实现测试：

```sh
node --test test/schema-upgrade.test.js test/schema-upgrade-acceptance.test.js
```

[h-064-schema-upgrade]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/064-schema-upgrade.md
