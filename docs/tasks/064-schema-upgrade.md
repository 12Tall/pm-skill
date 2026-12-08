# T-064：结构版本升级与失败回滚

来源：`U-FINISH-RESTS`；计划项`E2-MIGRATION`。基础：[T-032备份与恢复](032-backup-restore.md)。

```
BEGIN IMMEDIATE ─► 备份并检查 ─► 逐步升级 ─► 验证 ─► 写版本号 ─► COMMIT
                                    └──────── 任何失败 ─► ROLLBACK：原库内容不变，备份保留
```

现在只有第1版结构。本任务交付升级机制，只用合成的第2版验证；**不定义真实的第2版，不改`SCHEMA_VERSION`，不改现有表**。

## `src/schema-upgrade.js`

| 导出 | 说明 |
| --- | --- |
| `PROJECT_MIGRATIONS` | 冻结的空数组：正式发布的升级步骤，目前没有 |
| `readSchemaStatus(projectDir, options)` | 只读；返回`{projectId, revision, currentVersion, targetVersion, status}`；`status`为`current`或`upgrade_available` |
| `upgradeProject(projectDir, options)` | 见下 |

`options`只接受可选的`migrations`（默认`PROJECT_MIGRATIONS`）；`upgradeProject`另接受可选的`out`（备份位置，规则同`backupProject`）。

| 步骤（`migrations`每项） | 规则 |
| --- | --- |
| 形状 | 恰好`{from, to, up, verify}`；`from`为正安全整数，`to = from + 1`；`up` `verify`为函数 |
| 整组 | 从`from: 1`开始，连续、不重复；空数组的目标版本为1；否则为最后一项的`to` |
| `up(db)` `verify(db)` | 同步；返回Promise类对象→`MIGRATION_FAILED`。`verify`抛错或返回值不是`undefined`→失败 |
| 可信范围 | 步骤是本仓库的代码，不从文件、数据库或命令行读取 |

### `upgradeProject`顺序

1. 检查参数；不合法→`INVALID_ARGUMENT`。
2. 没有库→`NOT_INITIALIZED`，不新建文件。路径与符号链接规则同`backupProject`。
3. 打开数据库，`busy_timeout`为5000毫秒；关闭外键执行（SQLite重建表的要求）；`BEGIN IMMEDIATE`。拿不到锁→`BUSY`。
4. 在锁内读版本。等于目标→回滚空事务，返回`{status:"current", from, to, projectId, revision, backup:null}`，不建备份，文件内容不变。高于目标或不是正安全整数→`UNSUPPORTED_SCHEMA_VERSION`。
5. 锁仍持有时用`backupProject`做备份，再用`checkBackup`检查；项目ID与revision须与锁内读到的一致。失败→回滚，抛出原错误。
6. 依次执行`up`、`verify`，每步后把版本号改为该步的`to`。
7. 全部完成后执行`PRAGMA foreign_key_check`与`PRAGMA integrity_check`；项目ID与revision须不变。
8. `COMMIT`，返回`{status:"upgraded", from, to, projectId, revision, backup}`，`backup`为`backupProject`的结果。

| 失败 | 结果 |
| --- | --- |
| 第6、7步任何错误 | `ROLLBACK`；`MIGRATION_FAILED`，错误对象含`from` `to`（出错的那一步；第7步为整段）、`backup`（备份路径）和`cause`；原库的结构、数据、版本号不变；备份保留 |
| 步骤自己提交或回滚了事务 | 用每步的`SAVEPOINT`发现；`MIGRATION_TRANSACTION_BROKEN`，同样带`backup`；不能声称已回滚，消息提示用备份恢复 |
| `COMMIT`失败 | 尝试回滚，`MIGRATION_FAILED` |
| 进程在提交前被杀 | 下次打开时SQLite自行恢复为旧版本 |
| 任何情况 | 关闭连接；不自动恢复备份，不删除备份 |

升级不增加项目revision，不写`pm_project_history`，不改运行配置。

## 旧写者

| 情况 | 要求 |
| --- | --- |
| 升级前已打开的第1版`ProjectStore` | 升级后它的`apply`与各读取方法都报`UNSUPPORTED_SCHEMA_VERSION`，不写入任何内容；若现有代码有遗漏，修`src/project-store.js`使其在同一事务内检查 |
| 升级后新打开的第1版代码 | `UNSUPPORTED_SCHEMA_VERSION` |
| 升级进行中的第1版写入 | 等锁；等到后按上面两行处理，或报繁忙；不得写进第2版 |
| 旧版本写入先提交 | 升级在它之后进行，包含它的改动 |
| 回到第1版 | 用升级前的备份`restore --replace`？第1版代码面对第2版库时按现有`restore`规则处理，以实测为准写进文档，不改`restore` |

## `src/schema-upgrade-cli.js`

| 命令 | 输出 |
| --- | --- |
| `status --project ROOT` | `readSchemaStatus`结果，单行JSON |
| `upgrade --project ROOT [--out FILE]` | `upgradeProject`结果，单行JSON |
| `--help` | 单行JSON |

参数规则、错误输出与退出码同`backup-cli.js`；`MIGRATION_*`错误的JSON另含`from` `to` `backup`，不含`cause`。命令行不能注入步骤。目前`upgrade`总是`current`。

## 文档

新建`docs/schema-upgrade.md`，更新`docs/backup.md`（“结构升级”不再列为没有做）、`SKILL.md`、`README.md`，以图表为主。写明：目前没有第2版，命令不会改任何东西；升级须用户同意；先关闭其它使用者；失败后的状态与恢复；旧写者行为。另列“将来增加第2版时的清单”：改`SCHEMA_VERSION`与建表、加一个步骤、让备份与恢复同时认识旧版与新版、旧写者测试、合成库与真实库副本演练。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/schema-upgrade.js` `src/schema-upgrade-cli.js` `src/project-store.js`（只限上面旧写者的遗漏） `test/schema-upgrade.test.js` `docs/schema-upgrade.md` `docs/backup.md` `SKILL.md` `README.md`；已有测试中与文档直接冲突的期望值只改冲突处 |
| 独立测试 | `test/schema-upgrade-acceptance.test.js` |

只用合成临时项目。至少覆盖：没有步骤时文件逐字节不变；合成第2版（加列、重建表、改数据）与第3版连续升级；每个阶段失败后的结构、数据、版本号与升级前一致；外键损坏被发现；步骤自行提交；子进程在`up`中被SIGKILL；WAL与非WAL；两个升级同时进行；旧写者各种次序；备份可用第1版`restore`恢复到新目录并可继续写入；连接与临时文件无残留。
