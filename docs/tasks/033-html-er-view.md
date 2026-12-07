# T-033：只读HTML数据库ER视图

| 来源 | 内容 |
| --- | --- |
| `U-HTML-CHARTS-REQUEST` | 数据库关系图做成HTML，便于筛选、理解和展示 |
| `HTML-ER` | 区分物理外键与供应的逻辑关系；保持复合键顺序、可空、未知；不以名称推断关系或基数 |
| `U-ER-START` | 等待T-032时用户要求继续其它工作；选ER视图是主控建议 |

```mermaid
flowchart LR
  D[("--db 指定的SQLite文件")] -->|"只读结构，不读行"| S["er snapshot v1"] --> R["renderErHtml（纯函数）"] --> F["单个离线HTML"]
  L["--relations JSON（可选）"] -.->|"逻辑关系"| S
```

不读任何表的行、默认值、CHECK、触发器或SQL原文；不连接未指定的数据库；其它数据库类型、甘特、编辑不在范围。

## 命令

`node src/html-cli.js er --db FILE --out FILE [--relations FILE] [--exclude TABLE]...`

| 项 | 规则 |
| --- | --- |
| `--db` | 必填，无默认；已存在的普通文件，符号链接→`INVALID_ARGUMENT`；不是SQLite或损坏→`INVALID_DATABASE`；等待锁超过5秒→`BUSY` |
| `--out` | 必填；父目录须存在；不得与`--db`、其`-wal` `-shm` `-journal`或`--relations`相同 |
| `--exclude` | 可重复，完整表名，按SQLite的ASCII大小写规则匹配；不是通配符；没有匹配→`NOT_FOUND` |
| 写入 | 与`export`相同的原子写入、0600、链接检查；标记`<!-- pm-skill:er-html v1 -->`；三种页面不能互相覆盖→`OUTPUT_EXISTS` |
| 成功 | stdout单行`{"out","tables","foreignKeys","logicalRelations","excluded","bytes","gitIgnored"}` |
| 失败 | 与`export`相同；超过500张表或10000列→`TOO_LARGE` |
| `export` `repo` | 参数、输出、页面字节不变；`repo`仍不加载SQLite；`--help`列出三个命令 |

## 数据：`src/er-snapshot.js` 导出 `readErSnapshot({dbFile, relations, exclude})`

`relations`是已解析的JSON值或`undefined`。一次读取在同一个只读事务内完成；主数据库文件字节不变。

```text
{ contract:"pm.er-snapshot", version:1,
  name,                         数据库文件名，不含目录
  excluded,                     被排除的表数
  views:[名称],
  tables:[{ name, kind,         kind: table|virtual
    columns:null | [{name,type,nullable,primaryKey,generated}],
    uniques:[[列名…]] }],
  foreignKeys:[{ from, columns:[…], to, toColumns:null|[…], resolved,
    nullable, childUnique, onUpdate, onDelete }],
  logicalRelations:[{ from, columns, to, toColumns, label }] }
```

| 字段 | 规则 |
| --- | --- |
| 范围 | 不含`sqlite_`内部表与虚拟表的影子表；名称按UTF-8字节排序，列按声明顺序 |
| `type` | 声明的类型原文，未声明为`""` |
| `nullable` | `false`：NOT NULL、rowid别名的INTEGER主键、WITHOUT ROWID或STRICT表的主键列；其余`true`（SQLite普通主键允许NULL） |
| `primaryKey` | 在主键中的位置，从1开始；不在为`null` |
| `generated` | 生成列`true` |
| `uniques` | UNIQUE约束与唯一索引的列，保持声明顺序；不含主键、部分索引、表达式索引；去重，按内容排序 |
| 虚拟表 | 模块不可用时`columns:null`，不失败 |
| 外键 | 复合键为一条，保持`seq`顺序；省略目标列时取目标主键；目标表不存在或列对不上→`resolved:false`，`toColumns`取声明值或`null` |
| `nullable`（外键） | 任一外键列可空 |
| `childUnique` | 外键列集合等于主键或某个`uniques`→`true`；只依据声明的约束 |
| 排除 | 任一端被排除的关系不输出；被排除表名不出现在页面任何位置 |

`--relations`文件：`{"version":1,"relations":[{"from","columns","to","toColumns","label"}]}`，闭合字段；`label`可省，默认`""`，至多200字符；两侧列数相同且≥1；表和列须存在于数据库，否则`INVALID_ARGUMENT`；文件至多1 MiB、1000条；不推断基数。

## 页面：`src/er-view.js` 导出 `renderErHtml(snapshot, {generatedAt})`

纯函数，相同输入相同字节；非法输入抛`INVALID_ARGUMENT`；不import SQLite、pi、子进程。

```text
┌ 数据库名 · 生成时间 · 只读快照 ─────────────────────────────────┐
│ 12 张表 · 14 个外键 · 2 个逻辑关系 · 已排除 0                    │
│ 图例  ── 物理外键   - - 逻辑关系   N:1 / 1:1   ○ 可空            │
├ 搜索表或列 · 关系类型 · 只看选中表及相邻表 · 清除 ───────────────┤
│ [关系图：内嵌SVG，表为方框，横向滚动限于图内]                    │
│ ▾ orders   列 · 类型 · 主键 · 外键 · 可空 · 唯一                 │
│   引用 → customers    被引用 ← order_items                       │
└──────────────────────────────────────────────────────────────────┘
```

| 项 | 规则 |
| --- | --- |
| 图 | 布局确定；方框互不重叠；方框列出表名、主键列与关系用到的列；连线从子表指向父表；自引用、环、多条平行外键都可见；无关系的表单独排在下方 |
| 区分 | 物理外键实线，逻辑关系虚线，并有文字；不只靠颜色 |
| 基数 | `childUnique`为真写`1:1`，否则`N:1`；可空另标；逻辑关系不写基数 |
| 未知 | `resolved:false`写“目标不存在或不匹配”；`columns:null`写“列未知” |
| 文字等价 | 图中每条关系在表详情里都有文字；无JavaScript时全部可读 |
| 筛选 | 搜索不分大小写匹配表名和列名；命中表保留；隐藏的关系数量写出；图与列表一致；不改变上方统计 |
| 选中 | 点击或键盘选中方框或表标题，突出它的关系；“只看选中表及相邻表”仅在有选中时可用 |
| 空 | 没有表、没有关系、无命中各有说明 |
| 其余 | 主题、键盘、`aria-live`、360px页面无横向滚动、打印完整展开后恢复：同T-030、T-031 |
| 安全 | T-030“安全”一节全部适用；表名、列名、类型、label都是不可信文本 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/er-snapshot.js` `src/er-view.js` `src/html-cli.js` `test/er-view.test.js` |
| 独立测试 | `test/er-view-acceptance.test.js` `test/er-cli-acceptance.test.js` |

`src/html-view.js`、`src/repo-view.js`、`src/repo-snapshot.js`不改，可import其导出。测试只用临时合成数据库。浏览器检查与文档由主控执行。`npm test`固定清单不变。

## 合并与浏览器检查后的调整

| 项 | 规则 |
| --- | --- |
| 省略目标列且目标表不存在 | `resolved:false`、`toColumns:null`，不报错；程序内部错误不得报告为`INVALID_DATABASE` |
| `resolved` | 只看目标表与列是否存在、列数是否相同；不要求目标列唯一 |
| 层次 | 有关系的表从左到右分层：子表在左，被引用的父表在右；环按确定规则断开；层内排序减少交叉 |
| 连线 | 从子表的外键列所在行出发，到父表被引用列所在行；复合键取第一列；不穿过其它方框；平行外键分开 |
| 连线文字 | 互不重叠，不压方框；图中只写`N:1`或`1:1`，可空加`○`，逻辑关系写label（过长截断，详情里有全文） |
| 边距 | 图内四周空白≤40px；筛选或“只看相邻表”后重新贴合可见方框，清除后恢复 |
| 突出 | 选中时箭头与连线同色 |
| 详情 | 超过8张表时默认收起，有展开/收起标记；选中的表自动展开；“全部展开/收起”按钮 |
| 窄屏 | 关系说明换行；列表格在自己的区域内横向滚动 |
| 概览文字 | “物理外键 6 个”这类“名称 数量 单位”与“6 个外键”都可以 |

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| Node 22.13.0 | 自带SQLite没有任何虚拟表模块（无fts3/4/5、rtree）。虚拟表仍列出，`columns:null`并写明原因；SQLite此时不标影子表，它们按普通表显示 |
| 测试 | 同一测试在两个版本都不跳过：有fts5时验证虚拟表列与影子表隐藏；没有时用`PRAGMA writable_schema`写入虚拟表定义，验证`columns:null`。其余断言（排序、视图、`sqlite_`内部表）与模块无关，两个版本都执行 |
