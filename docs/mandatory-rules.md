# 强制约定单一来源

## 原因

强制约定影响安全、同意、证据与执行顺序，不采用渐进式暴露。加载技能或连接MCP时，必须完整提供M1–M25。

## 渠道

| 渠道 | 状态 | 来源或门禁 |
| --- | --- | --- |
| `SKILL.md` | 已实现 | 包含`renderMandatoryBlock()`的逐字结果 |
| MCP `instructions` | 已实现 | 导航表后附`renderMandatoryLines()` |
| 项目`AGENTS.md`/`CLAUDE.md` | 已实现 | `rules.agents-block`预览；经同意写入受管区块 |
| 宿主钩子注入 | 已实现 | Claude Code四类`SessionStart`；pi每次`before_agent_start`；Antigravity会话开始及压缩后首次调用 |
| 项目规则注入 | 已实现 | 已开启规则在M1–M25之后注入；见[项目可选规则](project-rules.md) |
| 宿主加载检查 | 已实现 | `host.enforcement-check`按守卫生成配置检查；修复须用户同意 |

## 受管区块

| 项 | 值 |
| --- | --- |
| 开始标记 | `<!-- pm-skill:mandatory v1 begin -->` |
| 结束标记 | `<!-- pm-skill:mandatory v1 end -->` |
| 默认文件 | `<ROOT>/AGENTS.md` |
| 可选文件 | `<ROOT>/CLAUDE.md` |
| 预览 | `node src/rules-cli.js agents-block --project ROOT [--file AGENTS.md\|CLAUDE.md]` |
| 写入 | 同上并加`--write`；能力同意等级为`user` |

| 状态 | 含义 | `--write`行为 |
| --- | --- | --- |
| `absent` | 文件不存在 | 创建仅含受管区块的文件 |
| `missing` | 文件存在但无标记 | 保留原字节，空一行后追加区块 |
| `current` | 唯一区块与当前渲染一致 | 不写入 |
| `stale` | 唯一且平衡的区块不是当前版本 | 仅替换受管区块 |
| `conflict` | 标记不平衡或存在多个区块 | 返回`CONFLICT`，不修改文件 |

ROOT与目标文件不得是符号链接。写入使用目标目录内的临时文件，并在复核目标未变化后原子替换。

## 更新规则

```text
src/mandatory-rules.js
├─ SKILL.md
├─ MCP instructions
├─ AGENTS.md / CLAUDE.md受管区块
├─ 三宿主钩子注入
└─ host.enforcement-check加载检查
```

只编辑`src/mandatory-rules.js`中的版本和规则。其它渠道由渲染器更新，测试逐字检查同步与长度预算。
