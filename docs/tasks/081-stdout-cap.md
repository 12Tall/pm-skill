# T-081：命令任务的stdout只保留最后4 MiB

来源：`U-TOKEN-OPT-CODE-20261209`、`U-TOKEN-OPT-DECIDE-20261209`；计划项`E-HEADLESS-STDOUT-CAP`。高风险（派工）。

## 1. 规则

`MAX = 4 MiB = 4194304`字节；`N` = 命令任务（显式`command`与agent命令）stdout实际收到的总字节数。

| 情形 | `text` | `stdoutBytes` | `stdoutTruncated` |
| --- | --- | --- | --- |
| `N ≤ MAX` | 全部输出，与现在逐字节相同 | `N` | `false` |
| `N > MAX` | 最后`MAX`字节；去掉开头最多3个UTF-8后续字节（`0x80–0xBF`），保证从完整字符开始，再解码 | `N` | `true` |

| 约束 | 规则 |
| --- | --- |
| 内存 | 任何时刻保存的stdout不超过`MAX`加一个数据块；不得先拼出全部输出再截取 |
| 日志文件 | 传了日志文件时仍写入全部原始输出，不截断 |
| `reason` | 判断规则不变；`empty_output`按保留下来的`text`判断 |
| pi预设任务 | `runWorker`结果与公开结果都不增加这两个字段，其它不变 |
| stderr | 不变（仍保留最后4000字符） |

## 2. 结果中的字段

| 位置 | 命令任务 | pi任务 |
| --- | --- | --- |
| `runWorker`返回值（`src/headless.js`） | 增加`stdoutBytes`（非负整数）、`stdoutTruncated`（布尔） | 不增加 |
| `run`输出、`jobs`的`results.jsonl`、`queue`的结果记录 | 同上两个字段 | 不增加 |
| `NAME.txt` | 写入保留下来的`text` | 不变 |

键的顺序不属于本合同。本合同之前保存的`queue`状态与结果文件仍须能读取：读取时这两个字段可以没有。

## 3. advisor

`src/advisor.js`：`runWorker`结果`ok`且`stdoutTruncated === true`时，抛出`INVALID_OUTPUT`（与今天输出超过4 MiB时的错误相同），不解析截断后的文字。其它行为不变。

## 4. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/headless.md` | 结果字段表加`stdoutBytes`、`stdoutTruncated`；一句话说明命令任务只保留最后4 MiB，完整输出只在日志文件里（若有） |
| `docs/claude-advisor.md` | 只在有关处加一句：输出被截断视为无效输出 |

不改`README.md`、`SKILL.md`、`docs/testing.md`。

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/headless.js` `src/headless-jobs.js` `src/headless-queue.js` `src/headless-cli.js` `src/advisor.js` `test/stdout-cap.test.js` 上节文档；已有`test/headless*.test.js`、`test/advisor*.test.js`中因结果多了两个字段而直接冲突的期望值只改冲突处 |
| 独立测试 | `test/stdout-cap-acceptance.test.js`：各表各行；用`node -e`合成输出（如5 MiB已知图案、多字节字符跨截断点、恰好`MAX`与`MAX+1`字节、空输出）；经公开`run`/`jobs`/`queue` CLI与导出的`runWorker`检查`text`、`NAME.txt`和两个字段；advisor截断时为`INVALID_OUTPUT`（用模拟命令代替`claude`）；pi任务结果没有这两个字段（不调用真实pi，可只查argv/形状所需的导出） |

验收命令（精确Node 22.13.0与26.13.1）：`node --test test/stdout-cap*.test.js test/headless*.test.js test/advisor*.test.js`与`npm test`。不调用任何模型，只用合成临时目录。
