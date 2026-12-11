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
| 装什么 | 提交里的`README.md` `SKILL.md` `package.json` `src` `hosts` `config` `docs` `examples` `scripts` `test`；与工作区改动无关 |
| 保留几版 | 当前版与上一版；再次更新会删除更早的那份（校验完好才删） |
| 换回后又想用新版 | 再运行一次`rollback` |
| 手工安装的旧目录 | 不会被接管；装到新目录，再改宿主的路径 |
| 项目数据 | 在各项目的`.pm/`里，安装、更新、回滚都不碰；更新前可先[备份](backup.md) |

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
