# T-032：计划数据库备份与恢复

| 来源 | 内容 |
| --- | --- |
| `IMPR-E2` | 一致备份和恢复演练；不把复制活跃WAL当备份 |
| `U-BACKUP-START` | 主控询问是否做备份与恢复后，用户回复继续其它工作 |

```mermaid
flowchart LR
  DB[(".pm/project.sqlite")] -->|"backup：VACUUM INTO + 校验"| B["备份文件"]
  B -->|"check"| OK{可用?}
  B -->|"restore：复制 + 校验"| N[(新数据库)]
  DB -.->|"--replace：整组移走，不删除"| O["backups/before-restore-…/"]
```

只支持现有schema v1；不做结构升级、定时备份、上传、加密、自动清理。

## 命令：`src/backup-cli.js`

| 命令 | 作用 |
| --- | --- |
| `backup --project ROOT [--out FILE]` | 写一个一致的单文件备份，校验后才出现在目标位置 |
| `check --file FILE` | 只检查备份，不改任何项目 |
| `restore --project ROOT --file FILE [--replace]` | 用备份建立项目数据库 |

| 输出 | 单行JSON；失败为stderr单行`{"error":{"code","message"}}`、stdout空、退出1；`--help`不加载SQLite |
| --- | --- |
| `backup` | `{out,projectId,name,revision,bytes,sha256,gitIgnored}`；`gitIgnored`为true/false，非Git仓库null |
| `check` | `{file,projectId,name,revision,updatedAt,bytes,sha256}` |
| `restore` | `{dbPath,projectId,name,revision,previous}`；`previous`为`null`或`{dir,revision}`，旧库不可读时`revision:null` |

## 备份

| 项 | 规则 |
| --- | --- |
| 默认位置 | `<ROOT>/.pm/backups/<UTC yyyyMMddTHHmmssZ>-r<revision>.sqlite`；`backups`不存在则建为0700；重名时加`-2`、`-3` |
| `--out` | 相对cwd；父目录须存在；目标已存在→`OUTPUT_EXISTS`，从不覆盖 |
| 方法 | 只读连接 + `VACUUM INTO`到同目录0600临时文件；不用文件复制，不用Node的`backup()`（22.13.0没有） |
| 内容 | 整个库：计划、来源、历史、工作量、运行配置及其确认，以及库中其它表 |
| `revision` | 从备份文件自身读取，不是备份前的源库 |
| 校验 | 通过“可用”检查后才以不覆盖方式落到目标名（如`link`后`unlink`临时名）；失败不留文件 |
| 源库 | 内容、revision、历史不变；写入者可同时工作；等待超过5秒→`BUSY` |

## 可用检查（三个命令共用）

`integrity_check`为`ok` · `foreign_key_check`无结果 · 项目schema v1且已建档 · 工作量扩展（若有）版本受支持 · 运行配置（若有）版本受支持。

| 情况 | 错误码 |
| --- | --- |
| 不是SQLite、截断、损坏、外键不一致 | `INVALID_BACKUP` |
| 没有项目 | `NOT_INITIALIZED` |
| 更高或未知版本 | `UNSUPPORTED_SCHEMA_VERSION` |
| 备份旁有非空`-wal`或`-journal` | `INVALID_BACKUP`（说明它是活动数据库的文件） |
| 备份不存在、不是普通文件、是符号链接 | `INVALID_ARGUMENT` |

检查不修改备份文件，也不在其旁边留下文件。

## 恢复

```text
1 复制备份到 .pm/ 内0600临时文件，校验该副本
2 已有数据库？ 无 → 4        有，未加--replace → ALREADY_INITIALIZED
3 --replace：
    可读 → projectId须相同，否则 PROJECT_MISMATCH；能取得独占锁，否则 BUSY
    不可读（损坏）→ 允许，previous.revision = null
    project.sqlite 与 -wal -shm -journal 整组移到 .pm/backups/before-restore-<UTC>/（0700）
4 临时文件改名为 project.sqlite
```

| 项 | 规则 |
| --- | --- |
| “已有数据库” | 主文件或任一`-wal` `-shm` `-journal`存在都算；旧附属文件绝不留在新库旁 |
| 旧库 | 只移动，不删除、不改写；保持原文件名，移走的整组可直接打开 |
| 中途失败 | 移回原处，报告原错误；移不回时错误信息写明旧文件所在目录 |
| `.pm` | 不存在则创建；`.pm`、`backups`或数据库为符号链接→`INVALID_ARGUMENT`，与现有存储规则一致 |
| 结果 | 逻辑内容与备份相同，不增加revision或历史；运行配置确认随备份回到当时状态 |
| 备份文件 | 不变，可重复使用 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/project-backup.js` `src/backup-cli.js` `test/backup.test.js` |
| 独立测试 | `test/backup-acceptance.test.js` |

`src/project-store.js`、`src/store.js`、`src/workload.js`不改，可import其导出。核心模块供CLI使用，不import pi。测试只用临时合成项目；真实计划的备份演练由主控执行，且不在真实项目上恢复。`npm test`固定清单不变。

## 首次合并测试后的调整

| 项 | 规则 |
| --- | --- |
| 独占锁 | 必须真正阻止其它写入者：只读连接的`BEGIN EXCLUSIVE`不加锁，须用可写连接；等待超过5秒→`BUSY` |
| 持锁期间 | 移走旧库并放好新库后才释放；`previous.revision`与projectId在持锁后读取 |
| 旧库字节 | 主文件、`-wal`、`-journal`移走前后逐字节相同；关闭连接不得触发checkpoint，也不得删除新库旁的文件 |
| `-shm` | 可重建的索引，随整组移走，内容可变 |
| `BUSY` | 不留下归档目录、临时文件，旧库不变 |
| `gitIgnored` | 使用`src/repo-snapshot.js`的`gitEnvironment()`与`core.fsmonitor=false`，同T-031 |
| 落盘 | 备份与恢复的临时文件在放到目标名之前`fsync` |
