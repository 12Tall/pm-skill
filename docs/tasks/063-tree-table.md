# T-063：树形表格命令

来源：`U-TREE-TABLE`、`U-TREE-TABLE-JS`、`U-TREE-TABLE-APPROVED`。

```
计划库 ─┐                    ┌─ markdown：GitHub、聊天
        ├─► tree-table.js ───┤
JSON  ──┘                    └─ text：终端等宽文字
```

不加依赖，不改计划内容，不改HTML页面。

## `src/tree-table.js`（纯函数，不读文件、不import SQLite）

| 导出 | 说明 |
| --- | --- |
| `renderTreeTable(table, {format})` | `format`为`markdown`或`text`；返回以一个换行结尾的字符串；不修改输入 |
| `displayWidth(text)` | 终端列宽，规则见“text” |

`table`恰好`{columns, rows}`：

| 字段 | 规则 |
| --- | --- |
| `columns` | 1–20项；每项是非空字符串，或恰好`{title, align}`，`align`为`left`或`right`；字符串等于`left` |
| `rows` | 0–10000行（含所有子行）；每行恰好`{cells}`或`{cells, children}`；层数≤100，根为第1层 |
| `cells` | 数量等于列数；每格是字符串，或恰好`{markdown}`（非空字符串） |
| 不合法（含循环引用、非普通对象、稀疏数组、访问器属性、未知字段） | `INVALID_ARGUMENT` |

树线只画在第一列。根行没有前缀；多个根依次列出。

| 位置 | 前缀 |
| --- | --- |
| 非末子项 / 末子项 | `├─ ` / `└─ ` |
| 上级（不含根）不是末子项 / 是末子项 | `│` + 两个空位 / 三个空位 |

### 文字清理（两种格式，先做；列标题也做）

| 字符 | 处理 |
| --- | --- |
| 连续的空白（含换行、制表、U+2028、U+2029） | 一个空格；首尾去掉 |
| 其余C0、C1、U+007F、双向控制符（U+061C、200E、200F、202A–202E、2066–2069）、落单的代理项 | 每个换成U+FFFD |

### `markdown`

| 项 | 规则 |
| --- | --- |
| 结构 | 标题行、分隔行、数据行；`| a | b |`；左对齐`---`，右对齐`---:`；空格子为`| |`中的空内容 |
| 空位 | `&nbsp;` |
| 字符串格 | 显示为原文：`&` `<` `>`换成实体，``\ ` * _ { } [ ] ( ) # + - . ! | ~``中会改变显示的都要转义；允许对这些字符一律加反斜杠 |
| `{markdown}`格 | 除清理外原样输出，但未转义的`|`要转义（含代码片段里的）；已经是`\|`的不重复转义 |
| 前缀 | 不转义 |

### `text`

| 项 | 规则 |
| --- | --- |
| 结构 | 标题行加数据行，列间两个空格，按列宽补空格，行尾不留空格；没有边框 |
| 空位 | 普通空格 |
| `{markdown}`格 | 输出清理后的原文 |
| 宽度 | 按字素计：东亚宽与全角字符、表情为2；组合字符不另计；其余（含宽度不定的字符与树线）为1 |

## `src/tree-table-cli.js`

| 命令 | 说明 |
| --- | --- |
| `plan --project ROOT [--root ID] [--columns LIST] [--depth N] [--unfinished] [--format FORMAT]` | 输出计划树 |
| `json --file FILE [--format FORMAT]` | 输出UTF-8 JSON文件里的`table`；文件≤4 MiB |
| `--help` | 单行JSON，形状同`html-cli.js` |

`FORMAT`默认`markdown`。成功时标准输出就是表格本身（不是JSON），退出码0。失败时标准错误为单行`{"error":{"code","message"}}`，标准输出为空，退出码1；参数规则（重复、未知、缺值）与`trace-cli.js`相同。管道提前关闭时不输出堆栈。

### `plan`的列

第一列总是`任务`（标题）。`--columns`为逗号分隔、不重复，按给出的顺序；默认`state,points`。

| 名称 | 标题 | 内容 | 对齐 |
| --- | --- | --- | --- |
| `id` | `ID` | 节点ID | left |
| `state` | `状态` | 与HTML页面相同的中文名，不带图标 | left |
| `category` | `分类` | 分类 | left |
| `points` | `点数` | 叶子的有效点数；没有则`—`；父任务为空 | right |
| `leaves` | `叶子完成` | 父任务：后代叶子中已完成数/未取消数，如`3/12`；叶子为空 | right |
| `owner` | `负责人` | 直接登记在该节点上的负责人；没有则为空 | left |

| 选项 | 规则 |
| --- | --- |
| `--root ID` | 该节点成为唯一的根；不存在→`NOT_FOUND` |
| `--depth N` | 1–100的整数；根为第1层；更深的不显示。`leaves`仍按全部后代计算 |
| `--unfinished` | 保留状态不是`done`、`cancelled`的节点及它们到根的上级；先筛选，再按`--depth`截断；`leaves`不受影响；末子项按显示出来的行判断 |
| 没有节点 | 只有标题与分隔行 |
| `owner`与树的版本不一致 | 重读，最多3次；仍不一致→`BUSY` |

顺序与`project-cli.js tree`相同。大项目不得因递归过深而崩溃；计划树超过`renderTreeTable`的行数或层数时按`INVALID_ARGUMENT`报错，不截断、不静默丢行。

## 文档

新建`docs/tree-table.md`。更新：

| 文件 | 内容 |
| --- | --- |
| `AGENTS.md` | “优先用图、示意图、公式、表格”一条加上：有上下级的数据优先用树形表格（`U-TREE-TABLE`）；没有上下级的用普通表格 |
| `SKILL.md` | “表达”同样加上；能力表与按需读取表加入口 |
| `README.md` | 能力表加入口 |
| `SKILL.md` `README.md` `docs/task-models.md` | 只把确实有上下级的表格改成第一列带树线的Markdown表格；含义、命令、链接、规则一条不少；不为了改而改。`docs/task-models.md`的第3版结构应改 |

`docs/tree-table.md`须写明：Markdown里不能运行脚本，所以是生成文字；不能折叠，要折叠用HTML页面；宽度不定的字符在个别终端可能对不齐；`{markdown}`格是原样输出，只放可信内容；计划文字可能含私人信息，贴到外面之前先看；文字里的`@名字`贴到GitHub可能通知那个人。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/tree-table.js` `src/tree-table-cli.js` `test/tree-table.test.js` `docs/tree-table.md` `AGENTS.md` `SKILL.md` `README.md` `docs/task-models.md`；已有测试中与文档改写直接冲突的期望值只改冲突处 |
| 独立测试 | `test/tree-table-acceptance.test.js` |

至少覆盖：多级树线（末子项与非末子项、多根）、两种格式的逐字节样例、转义、终端控制字符、中文与表情宽度、每个列、筛选与深度组合、负责人、空计划、非法输入、计划库内容不变、深层与大量节点。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `src/workload.js` | 实现可改，只限把`readProgress`用到的递归遍历（`analyzeTree`、`collectLeaves`）改为循环；返回值、顺序、错误码与错误优先级逐项不变 |
| 深层计划 | 10000个节点的单链上，`plan --depth 1`在`--root`有无两种情况下都能输出 |
