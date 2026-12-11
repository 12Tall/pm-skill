# 数据库ER网页

把一个SQLite文件的表结构导出为离线、只读的网页。

```mermaid
flowchart LR
  D[("你指定的SQLite文件")] -->|"表、列、外键"| E["html-cli.js er"] --> F["er.html"] --> B[浏览器打开]
  R["relations.json（可选）"] -.->|逻辑关系| E
```

```sh
node /绝对路径/pm-skill/src/html-cli.js er --db /路径/app.sqlite --out /路径/er.html
```

| 想要 | 选项 |
| --- | --- |
| 去掉某张表 | `--exclude 表名`，可重复；完整表名，不是通配符 |
| 补充没有声明外键的关系 | `--relations relations.json` |

`--db`没有默认值，不会自动打开计划库。不支持其它数据库。

```json
{"version": 1, "relations": [
  {"from": "orders", "columns": ["customer_email"], "to": "customers", "toColumns": ["email"], "label": "按邮箱匹配"}
]}
```

## 页面

| 标记 | 含义 |
| --- | --- |
| 实线 | 数据库声明的外键 |
| 虚线 | 你在`relations.json`里写的逻辑关系；不标基数 |
| `N:1` / `1:1` | 只由声明的主键和唯一约束得出 |
| ○ | 外键列可空 |
| 目标不存在或不匹配 | 外键指向的表或列对不上 |
| 列未知 | 当前SQLite不能加载该虚拟表的模块 |

不会按`_id`之类的列名猜关系。搜索和“只看选中表及相邻表”不改变上方统计。

## 错误

| 错误 | 处理 |
| --- | --- |
| `INVALID_DATABASE` | 不是SQLite文件，或已损坏 |
| `NOT_FOUND` | `--exclude`的表不存在 |
| `OUTPUT_EXISTS` | 目标不是ER页面，换一个`--out` |
| `BUSY` | 数据库被占用超过5秒，稍后重试 |
| `TOO_LARGE` | 超过500张表或10000列，用`--exclude`缩小 |
| `INVALID_ARGUMENT` | 选项、路径或`relations.json`不对 |

## 分享前

| 页面里有 | 页面里没有 |
| --- | --- |
| 数据库文件名、表名、列名、类型、约束、视图名、`label` | 行数据、默认值、CHECK、触发器、视图SQL、被排除的表名 |

表名和列名本身也可能敏感。页面不联网，筛选只是隐藏，不是权限控制。

| 限制 | |
| --- | --- |
| Node 22.13.0 | 自带SQLite没有FTS、R-Tree模块：这类虚拟表显示“列未知”，其影子表（如`docs_data`）按普通表显示，可用`--exclude`去掉 |

契约：[T-033][h-033-html-er-view]。测试：

```sh
node --test test/er-view.test.js test/er-view-acceptance.test.js test/er-cli-acceptance.test.js
```

[h-033-html-er-view]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/033-html-er-view.md
