# 备份与恢复

给计划数据库做一个一致的备份；丢失、损坏或改错时恢复。

```mermaid
flowchart LR
  DB[("项目/.pm/project.sqlite")] -->|backup| B["备份文件"] -->|check| OK{可用?}
  B -->|restore| N[("新数据库")]
  DB -.->|"restore --replace：移走，不删除"| O["用户状态目录/backups/项目ID/before-restore-…/"]
```

```sh
B=/绝对路径/pm-skill/src/backup-cli.js
node $B backup  --project /绝对路径/我的项目
node $B check   --file /路径/备份.sqlite
node $B restore --project /绝对路径/我的项目 --file /路径/备份.sqlite
```

| 想要 | 做法 |
| --- | --- |
| 换位置 | `backup --out /其它磁盘/plan.sqlite`；目录须已存在，从不覆盖 |
| 默认位置 | 用户状态目录的`backups/<projectId>/` |
| 防磁盘故障 | 用`--out`放到另一块磁盘 |
| 数据库丢了 | `restore` |
| 回到旧版本 | 先关闭使用该项目的其它程序，再`restore --replace` |
| 升级数据库结构 | 见[结构版本升级](schema-upgrade.md)；须用户明确同意并先关闭其它使用者 |
| 撤销一次`--replace` | 见[撤销](#撤销一次--replace) |

## 状态目录

| 环境 | 根目录 |
| --- | --- |
| `PM_SKILL_STATE_DIR`为非空绝对路径 | 该路径 |
| Windows | `%LOCALAPPDATA%/pm-skill`；无绝对值时用用户目录下的`AppData/Local/pm-skill` |
| 其它系统 | `$XDG_STATE_HOME/pm-skill`；无绝对值时用`~/.local/state/pm-skill` |

相对或空的覆盖值会被忽略。默认备份文件权限为0600，新建目录权限为0700。

## 恢复会发生什么

| 情况 | 结果 |
| --- | --- |
| 没有数据库 | 用备份建立 |
| 已有数据库，没加`--replace` | `ALREADY_INITIALIZED`，不改动 |
| `--replace`，同一项目 | 旧库整组移到状态目录的`before-restore-<时间>/`，再放入备份 |
| `--replace`，旧库已损坏 | 同上，`previous.revision`为`null` |
| 状态目录与`.pm/`跨设备 | 归档回退到`.pm/backups/before-restore-<时间>/` |
| `--replace`，另一个项目 | `PROJECT_MISMATCH`，不改动 |

备份之后的计划改动不在恢复后的库里；运行配置的确认也回到备份当时，恢复后先`cli.js show`核对。

## 撤销一次`--replace`

旧库在`previous.dir`里。`previous.location`说明归档在`state`还是`project`。

归档可能带`-wal`，不能直接当备份用；复制到一个空目录再备份：

```sh
mkdir -p /新的空目录/.pm
cp /previous.dir的路径/* /新的空目录/.pm/
node $B backup  --project /新的空目录 --out /路径/old.sqlite
node $B restore --project /绝对路径/我的项目 --file /路径/old.sqlite --replace
```

## 错误

| 错误 | 处理 |
| --- | --- |
| `BUSY` | 有程序正在写，稍后重试 |
| `INVALID_BACKUP` | 文件损坏、不是备份、任务类型/台账/其它可选扩展残缺，或是活动数据库的文件；换一个备份 |
| `NOT_INITIALIZED` | 里面没有项目 |
| `UNSUPPORTED_SCHEMA_VERSION` | 由更新版本的技能创建，用对应版本恢复 |
| `OUTPUT_EXISTS` | 换一个`--out` |
| `INVALID_ARGUMENT` | 选项不对、文件不存在，或路径是符号链接 |

## 范围

| 备份里有 | 备份命令没有做 |
| --- | --- |
| 整个库：计划、用户原话、历史、工作量、负责人、节点任务类型、问题/风险台账、运行配置 | 加密、上传、定时备份、自动清理 |

结构升级由独立的[`schema-upgrade-cli.js`](schema-upgrade.md)负责，并在持锁时先调用这里的备份与检查。当前仍只有v1，没有已发布的升级步骤。

备份与原库一样敏感。输出的`gitIgnored`为`false`时，备份可能被提交到Git。

契约：[T-032][h-032-backup-restore]。测试：

```sh
node --test test/backup.test.js test/backup-acceptance.test.js
```

[h-032-backup-restore]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/032-backup-restore.md
