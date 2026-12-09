# T-082：自进化验收提示的差异限48 KiB

来源：`U-TOKEN-OPT-CODE-20261209`、`U-TOKEN-OPT-DECIDE-20261209`；计划项`E-EVOLVE-DIFF-BUDGET`。高风险（派工）。

现状：`src/evolve.js`的`acceptancePrompt`放入完整暂存差异（`Complete diff:`）；提示超过100000字节时任务无效，验收失败。

## 1. 新导出函数

`export function boundDiff({ diff, files, budgetBytes })`，纯函数，不读Git、不写文件。

| 输入 | 类型 |
| --- | --- |
| `diff` | 字符串：`git diff`全文 |
| `files` | 数组，按Git输出顺序：`{ path: string, added: 非负整数或null, deleted: 非负整数或null }`；`null`表示二进制 |
| `budgetBytes` | 非负安全整数 |

输入不合法时抛出`INVALID_ARGUMENT`。返回`{ text, included, omitted }`（`included`/`omitted`为路径数组）。

| 步骤 | 规则 |
| --- | --- |
| 1 分段 | 在每个以`diff --git `开头的行之前切开（字符串开头或`\n`之后）；第一个标题之前的文字丢弃 |
| 2 对不上 | 段数 ≠ `files.length`：`text = ""`，`included = []`，`omitted`为全部路径 |
| 3 装入 | 按顺序：已用字节 + 本段UTF-8字节 ≤ `budgetBytes`则装入，否则略过本段、继续看下一段 |
| 4 结果 | `text`为装入的段按原顺序拼接；字节数 ≤ `budgetBytes` |

## 2. 验收提示

| 项 | 规则 |
| --- | --- |
| Git | `stagedDiff`加`--no-renames`；另取`git diff --cached --no-ext-diff --numstat -z --no-renames BASE --`得到`files`（`-\t-\t`为二进制）；Git失败仍为`GIT_FAILED` |
| 预算 | `ACCEPTANCE_DIFF_BUDGET_BYTES = 49152`；实际预算 = `min(49152, 100000 − 固定部分字节)`，不小于0。固定部分 = `text`为空、`omitted`为全部路径时的完整提示 |
| 替换 | 原`Complete diff:\n${diff}`换成下面三段，用`\n\n`连接，其它段落不变 |

| 段 | 精确文字 |
| --- | --- |
| 文件表（总有） | `Changed files (${files.length}):`，其后每个文件一行：`${JSON.stringify(path)} +${added} -${deleted}`；二进制为`${JSON.stringify(path)} binary` |
| 略去的文件（`omitted`非空才有） | `Not in the diff below because of its size limit; read these files in the working tree: ${JSON.stringify(omitted)}` |
| 差异（总有） | `Diff of whole files (at most ${实际预算} bytes):\n${text}` |

固定部分本身已超过100000字节时不另作处理：与今天一样由任务校验拒绝。

## 3. 文档

`docs/evolution.md`：一行说明验收提示总是列出全部改动文件，差异按整文件最多48 KiB，其余要求审查者在工作树中读取。不改其它文档。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/evolve.js` `test/evolve-diff-budget.test.js` `docs/evolution.md`；已有`test/evolve*.test.js`中与本合同直接冲突的期望值只改冲突处 |
| 独立测试 | `test/evolve-diff-budget-acceptance.test.js`：`boundDiff`各表各行（略过大段后继续装入小段、恰好等于预算、段数对不上、多字节字符按字节计、非法输入）；若现有测试有可用的合成仓库与模拟`runWorker`方式，再经`runCycle`检查验收提示的三段精确文字、重命名按删除+新增出现、提示不超过100000字节 |

验收命令（精确Node 22.13.0与26.13.1）：`node --test test/evolve*.test.js`与`npm test`。不调用任何模型，只用合成临时Git仓库。
