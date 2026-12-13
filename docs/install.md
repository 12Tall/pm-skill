# 安装、更新与回滚

把本仓库某个提交装成技能目录；更新时保留上一版，可换回。

```mermaid
flowchart LR
  G[("本仓库的克隆")] -->|install| D["pm-skill/"]
  G -->|update| D
  D <-->|rollback：互换| P["pm-skill.previous/"]
```

在克隆里运行；`REF`是你审查过的提交：

```sh
node scripts/install.js install --ref REF --to /绝对路径/pm-skill
node scripts/install.js verify  --to /绝对路径/pm-skill
git fetch && node scripts/install.js update --ref 新REF --to /绝对路径/pm-skill
node scripts/install.js rollback --to /绝对路径/pm-skill
```

| 项 | 说明 |
| --- | --- |
| 目标 | `install`要求目录不存在，其父目录已存在，且在克隆之外 |
| 装什么 | 提交里的`README.md` `SKILL.md` `package.json` `src` `hosts` `config` `docs` `examples` `roles` `scripts` `test`；与工作区改动无关 |
| 保留几版 | 当前版与上一版；再次更新会删除更早的那份（校验完好才删） |
| 换回后又想用新版 | 再运行一次`rollback` |
| 手工安装的旧目录 | 不会被接管；装到新目录，再改宿主的路径 |
| 项目数据 | 在各项目的`.pm/`里，安装、更新、回滚都不碰；更新前可先[备份](backup.md) |

## 检查更新

```sh
node <技能目录>/src/release-check-cli.js check [--skill DIR] [--remote URL] [--timeout SECONDS]
```

| 状态 | `reason` | 处理 |
| --- | --- | --- |
| `update_available` | `null` | 显示当前版与最新版，询问是否执行仍须用户同意的`skill.update` |
| `current` | `null` | 最新正式版不高于本地版；输出一行后继续 |
| `unknown` | `no_version` | `package.json`的`version`不是精确的`X.Y.Z` |
| `unknown` | `no_remote` | 未传`--remote`，且技能目录不是Git工作树或没有`origin` |
| `unknown` | `git_missing` | 找不到`git`命令 |
| `unknown` | `timeout` | 检查超过时限；默认10秒，`--timeout`可设1至120秒 |
| `unknown` | `remote_error` | 远端不可达或`git ls-remote`失败 |
| `unknown` | `no_release_tags` | 远端没有符合`vX.Y.Z`且数字无前导零的正式标签 |

| 规则 | 说明 |
| --- | --- |
| 远端 | 优先用`--remote`；否则读取技能Git工作树的`origin` |
| 命令 | 运行`git ls-remote --tags --refs <remote>`；使用清理后的Git环境，禁用提示，SSH使用批处理模式 |
| 标签 | 仅比较`vX.Y.Z`；忽略`nightly-*`及其它标签；三段数字按数值比较 |
| 结果 | 任一检查结果都退出0并输出一行JSON；参数错误退出1并只向stderr输出一行JSON |
| 文件 | 检查不写入、创建或删除文件，也不使用缓存 |

## 错误

| 错误 | 处理 |
| --- | --- |
| `MODIFIED` | 安装目录被改过，`verify`列出差异；还原后重试，或装到新目录。没有强制选项 |
| `TARGET_EXISTS` | 换一个目录，或用`update` |
| `NOT_INSTALLED` | 不是本工具装的目录 |
| `NO_PREVIOUS` | 还没有更新过，没有上一版 |
| `NOT_FOUND` | 克隆里没有这个提交，先`git fetch` |
| `BUSY` | 另一个操作在进行；若上次被强行终止，确认没有进程后删除提示中的空锁目录 |
| 更新中途断电，`pm-skill/`不见了或是空的 | 上一版完整保存在`pm-skill.previous/`：删除空的`pm-skill/`和空锁目录，再把它改名回来 |

安装清单用于发现改动，不是签名。只在本机操作：不联网、不发布、不改宿主配置。

契约：[T-034][h-034-install-update]。测试：

```sh
node --test test/install.test.js test/install-acceptance.test.js
```

[h-034-install-update]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/034-install-update.md
