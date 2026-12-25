# 安装、更新与回滚

## 首选：独立安装脚本

脚本把受管工作树放在`<home>/.pm-skill/app`，并自动检测与注入已安装的 CLI。

| 场景 | 命令 |
| --- | --- |
| 下载后运行 | `node setup.js install` |
| 从克隆运行 | `node scripts/setup.js install` |
| 指定来源或版本 | `node scripts/setup.js install --from REPO --ref REF` |
| 更新最高正式版 | `node ~/.pm-skill/app/scripts/setup.js update` |
| 查看状态 | `node ~/.pm-skill/app/scripts/setup.js status` |
| 迁移已有副本 | `node scripts/setup.js install --migrate` |
| 卸载 | `node ~/.pm-skill/app/scripts/setup.js uninstall` |
| 仅预览 | 在安装、更新或卸载命令后加`--dry-run` |

下载单文件后可直接运行：

```sh
curl -fsSLO https://raw.githubusercontent.com/12Tall/pm-skill/main/scripts/setup.js
node setup.js install
```

Windows PowerShell 可先下载，再用 Node 运行：

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/12Tall/pm-skill/main/scripts/setup.js -OutFile setup.js
node setup.js install
```

| 选项 | 说明 |
| --- | --- |
| `--home DIR` | 使用隔离主目录；默认是当前用户主目录 |
| `--only HOST[,HOST]` | 只处理`claude-code`、`codex`、`antigravity`或`pi` |
| `--ref REF` | 检出指定标签或提交；默认取最高正式`vX.Y.Z`标签 |
| `--from REPO` | Git来源；默认是项目官方仓库 |
| `--migrate` | 备份并接管可确认属于pm-skill的旧副本 |
| `--dry-run` | 零写入，只显示计划 |

| 安全规则 | 行为 |
| --- | --- |
| 工作树有改动 | 更新或卸载报`DIRTY`，不删除app |
| 来源变化 | 更新报`SOURCE_MISMATCH` |
| 版本缺注入器（v0.12.0 及更早） | 报`INJECTOR_MISSING`；更新回到旧提交，新装清除本次克隆 |
| 同名非受管内容 | 单宿主报`conflict`，其它宿主继续 |
| 迁移备份 | 保存在`<home>/.pm-skill/backup/`，卸载不删除 |
| Codex钩子 | 保留用户钩子；安装后到`/hooks`确认信任 |

不便联网时，可在已有克隆中把`--from`指向本地仓库。测试时必须使用临时`--home`。

## 旧方式：pi 管理与全局共享

| 安装方式 | [旁路需求入口](pmp.md) |
| --- | --- |
| `pi install` | 包清单同时加载主技能和 `/pmp` 扩展 |
| `scripts/global.js install` | 主技能链接写入时登记同级 `pmp`；Claude Code 使用专用 mod，其它宿主使用技能退路 |
| `scripts/install.js` | 标准目录自动登记同级 `pmp`；更新 Claude Code 时会把受管旧技能链接升级为 mod |
| ├─ 标准目录 | 用户主目录下的 `.codex/skills`、`.claude/skills`、`.agents/skills`、`.gemini/config/skills`，目标名均为 `pm-skill` |
| 项目接入 | [按宿主预览](getting-started.md#让被管理的仓库自动加载)，确认 `--write` 后登记宿主钩子 |
| 冲突与回滚 | 保留用户的同名内容；回滚只撤销受管链接。独立安装的 `rollback` 需要上一版 |

pi 可管理一份真实技能目录，再把它链接到各 CLI 的技能发现目录。
独立安装仍可使用，但不会随 pi 更新。

```sh
pi install https://github.com/12Tall/pm-skill
pi list
```

在`pi list`显示的安装目录运行。先检查所有目标，再逐个接入需要的宿主。项目里的旧副本可能遮住全局版本。

```sh
cd /pi-list-显示的真实/pm-skill
node scripts/global.js doctor
node scripts/global.js install --host agents
# 仅在确认预览后执行
node scripts/global.js install --host agents --write

# 示例：Claude Code 已有独立副本，先预览迁移，再决定是否写入
node scripts/global.js install --host claude-code --migrate
node scripts/global.js install --host claude-code --migrate --write
# 撤销接入的预览；确认后加 --write 恢复旧副本
node scripts/global.js rollback --host claude-code
```

| pi 更新方式 | 作用 |
| --- | --- |
| `pi update` | pi 1.10.0 默认只更新自身，不更新已安装技能 |
| `pi update --all` | 更新 pi 本身及其管理的包；固定标签或提交不会自动切换到新版本 |
| `pi update https://github.com/12Tall/pm-skill` | 只更新该来源 |

只要安装路径不变，各链接就能看到新文件。更新后重载相应 CLI 或新开会话，检查实际加载路径。

| 宿主 | `/pmp` 额外要求 |
| --- | --- |
| Claude Code | 需支持 mod；旧版没有 mod 时不存在 `/pmp` |
| Codex | 项目 `.codex/hooks.json` 已写入，并在 `/hooks` 中信任钩子 |
| Antigravity | 项目 `.agents/plugins/pmp/` 已加载 |
| pi | 扩展已加载；项目会话可用 `/reload` |

卸载源之前先撤销接入。

### 命令

```text
node scripts/global.js doctor [--host NAME]
node scripts/global.js install --host NAME [--write] [--migrate]
node scripts/global.js rollback --host NAME [--write]
node scripts/global.js --help
```

| 规则 | 说明 |
| --- | --- |
| 单宿主 | `install`与`rollback`每次只处理一个`--host`，可多次执行 |
| 默认预览 | `install`与`rollback`缺少`--write`时不改文件 |
| 接管旧目标 | 仅`install --migrate --write`明确允许迁移旧目录或坏链接 |
| 链接类型 | Linux与macOS使用绝对目录软链接；Windows使用junction |
| `doctor` | 不执行外部命令；宿主目录只说明可能已安装，不能证明该 CLI 支持链接或已加载 |
| 新宿主 | 接入后，`session.boot`提示发现的未接入宿主目录，不自动写入 |
| 数据隔离 | 不修改项目计划库、MCP 注册或压缩配置；其它用户需各自接入 |
| 输出 | 成功时stdout只有一行JSON；写入后返回核验得到的实际状态 |
| 失败 | 退出1，stderr只有一行`{"error":{"code":"…","message":"…"}}` |
| 参数错误 | 错误消息列出允许值；完整原文以本机`--help`为准 |

`NAME`允许值与目标如下。推荐先用`agents`，供 pi 及兼容宿主发现。

| `NAME` | `homedir()`下的目标 |
| --- | --- |
| `claude-code` | `.claude/skills/pm-skill` |
| `codex` | `.codex/skills/pm-skill` |
| `gemini` | `.gemini/skills/pm-skill` |
| `opencode` | `.config/opencode/skills/pm-skill` |
| `agents` | `.agents/skills/pm-skill` |

成功结果结构为`{source,version,hosts:[{host,target,status,...}]}`。
`doctor`未指定宿主时可报告多个宿主；写操作仍是单宿主。

| `status` | 含义 |
| --- | --- |
| `missing` | 目标不存在 |
| `linked` | 已指向当前源；手工同源链接保持原样，`managed: false`，不能用本工具撤销 |
| `independent` | 目标是确认过的独立`pm-skill`目录 |
| `broken` | 目标是坏链接 |
| `foreign` | 目标属于其它目录或链接 |
| `source` | 目标就是当前源 |
| `conflict` | 目标类型不受支持 |

### 源与边界

源是`scripts/global.js`真实所属的技能根。脚本核对以下公开标识：

| 必须项 | 要求 |
| --- | --- |
| `package.json` | `name`为`pm-skill`，且存在有效`version` |
| `SKILL.md` | 存在且有效 |
| `src/project-cli.js` | 存在且有效 |

| 安全边界 | 行为 |
| --- | --- |
| 路径范围 | 目标只能位于当前用户`homedir()`下的固定宿主目录 |
| 路径关系 | 拒绝父目录链接、越界，以及源与目标互相包含 |
| 已有目标 | 拒绝非技能目录、文件和不支持的对象；旧链接须显式迁移 |
| 备份 | `skills`同级的`.pm-skill-global/`保存记录及旧对象；拒绝覆盖已有备份或迁移含`.pm`的目录 |
| 旧独立目录 | 迁移前须确认为`pm-skill`，并在同一文件系统移到技能发现目录之外 |
| 坏链或外链 | 只迁移链接本身，不移动或改写其指向的文件 |
| 安装核验 | 写入链接后重新核验；已正确链接时不重复改动 |
| 回滚 | 只撤销本工具管理且仍指向本源的链接，并恢复迁移前对象 |
| 错误安全 | 不删除他人链接，不递归删除；失败时尽量保留现场 |

测试或试用时应设置临时`HOME`与`USERPROFILE`，并使用最小技能副本。
不要让测试修改真实宿主配置。

## 独立目录安装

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
