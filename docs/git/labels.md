# GitHub类型标签

[← Git角色](../../roles/git.md)

## 标签映射

| 类型 | GitHub标签 | Issue表单 |
| --- | --- | --- |
| feature | `enhancement` | `feature.yml` |
| bug | `bug` | `bug.yml` |
| docs | `documentation` | `docs.yml` |
| question | `question` | `question.yml` |
| other | 不加标签 | 空白Issue |

## 自动规则

| 对象 | 规则 |
| --- | --- |
| PR | 标题以`feat`或`feat(scope)`开头时加`enhancement`；允许可选`!` |
| PR | 标题以`fix`或`fix(scope)`开头时加`bug`；允许可选`!` |
| PR | 标题以`docs`或`docs(scope)`开头时加`documentation`；允许可选`!` |
| PR | 其它标题不加类型标签；正文不参与判断 |
| Issue | 先检查标题，再检查正文；英文匹配不区分大小写 |
| Issue | 同一位置多个规则命中时，优先级为bug、文档、问题、功能 |
| Issue | 都未命中时不加标签 |

| Issue类别 | 英文关键词 | 中文关键词 |
| --- | --- | --- |
| bug | `bug` `error` `crash` `fail` `broken` `exception` | `报错` `错误` `失败` `崩溃` `异常` |
| 文档 | `doc` `docs` `readme` `typo` | `文档` `说明` |
| 问题 | `question` `how to` `how do` `why` | `如何` `怎么` `为什么`；标题以`吗？`或`？`结尾 |
| 功能 | `feature` `request` `add` `support` | `希望` `支持` `新增` `功能` |

## 工作流与安全

| 项 | 规则 |
| --- | --- |
| 触发 | Issue或PR创建、编辑时运行 |
| 代码来源 | 只检出仓库默认分支，不检出PR head |
| 权限 | 仓库内容只读；Issue与PR标签可写 |
| 保护人工选择 | 已有四种类型标签之一时不操作，不删除或覆盖标签 |
| 表单 | 四个Issue表单直接预设类型标签，自动规则不会替换它 |
| 竞态 | 检查与添加之间有人加了类型标签时，可能出现两个类型标签；工作流不删除标签，请人工去掉多余的 |
| 凭据 | 只使用GitHub提供的`GITHUB_TOKEN` |
| 实现 | 规则见[`scripts/label-rules.js`](../../scripts/label-rules.js) |
