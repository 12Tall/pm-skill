# 树形表格

`tree-table-cli.js`把计划树或本地JSON生成为普通文字，不写计划库。

```text
计划库 ─┐                         ┌─ markdown：GitHub、聊天
        ├─► tree-table-cli.js ───┤
JSON  ──┘                         └─ text：等宽终端
```

## 使用

```sh
node src/tree-table-cli.js plan --project /path/to/project
node src/tree-table-cli.js plan --project /path/to/project \
  --root IMPR-ROOT --columns id,state,points,owner --unfinished --depth 4
node src/tree-table-cli.js plan --project /path/to/project --format text
node src/tree-table-cli.js json --file /path/to/table.json --format markdown
```

| 命令 | 读取 | 写入 |
| --- | --- | --- |
| `plan` | 指定项目的计划树、有效点数、直接登记的负责人 | 无 |
| `json` | ≤ 4 MiB的UTF-8 JSON文件 | 无 |

`--format`为`markdown`（默认）或`text`。成功时标准输出只有表格；失败时标准错误是一行`{"error":{"code","message"}}`。

## 计划列

第一列始终是`任务`。`--columns`按逗号后的给定顺序添加列，默认`state,points`。

| 名称 | 标题 | 内容 |
| --- | --- | --- |
| `id` | `ID` | 节点ID |
| `state` | `状态` | `计划中`、`进行中`、`受阻`、`已完成`、`已取消` |
| `category` | `分类` | 节点分类 |
| `points` | `点数` | 叶子的有效点数；没有为`—`；父任务为空 |
| `leaves` | `叶子完成` | 父任务的“已完成后代叶子数/未取消后代叶子数” |
| `owner` | `负责人` | 直接登记在该节点上的负责人，不向上下级继承 |

| 选项 | 作用 |
| --- | --- |
| `--root ID` | 只把该节点作为根；不存在时报`NOT_FOUND` |
| `--depth N` | 显示1–100层，根是第1层；叶子统计仍读取全部后代 |
| `--unfinished` | 保留未完成、未取消节点及其到根的上级，再应用`--depth` |

顺序与`project-cli.js tree`一致。空计划仍输出标题；超过表格的100层或10000行限制时报`INVALID_ARGUMENT`，不会静默丢行。

## JSON形状

文件内容就是一个`table`对象：

```json
{
  "columns": ["任务", { "title": "点数", "align": "right" }],
  "rows": [
    {
      "cells": ["根任务", ""],
      "children": [
        { "cells": [{ "markdown": "**可信的** 子任务" }, "3"] }
      ]
    }
  ]
}
```

| 字段 | 规则 |
| --- | --- |
| `columns` | 1–20列；字符串为左对齐，或使用`{title,align}` |
| `rows` | 含子行共0–10000行，最多100层 |
| `cells` | 数量必须等于列数；字符串会按格式转义 |
| `{markdown}` | 清理控制字符后原样输出；只额外处理未转义的竖线 |

程序接口是`renderTreeTable(table, {format})`和`displayWidth(text)`，位于`src/tree-table.js`；渲染函数不读文件、不修改输入。

## 输出边界

| 情形 | 说明 |
| --- | --- |
| Markdown | Markdown里不能运行脚本；本工具生成的是文字，不是交互组件 |
| 折叠 | Markdown表格不能折叠；需要折叠、筛选和详情时用[HTML任务视图](html-view.md) |
| 终端宽度 | 宽度不定的字符在个别终端可能对不齐 |
| `{markdown}` | 这是原样输出入口，只放可信内容 |
| 私人信息 | 计划文字可能含私人信息，贴到外面之前先检查 |
| `@名字` | 文字贴到GitHub后可能通知对应的人 |

两种格式都会先合并连续空白、去掉首尾空白，并把终端控制字符、双向控制符和落单代理项替换为`�`。
