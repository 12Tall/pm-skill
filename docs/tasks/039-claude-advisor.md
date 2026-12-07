# T-039：Claude只读顾问（可选）

来源：`U-CLAUDE-PLAN-REQUEST`。节点：`CLAUDE-CONTRACT` `CLAUDE-ADAPTER` `CLAUDE-TEST`。真实调用属于`CLAUDE-REAL-CHECK`，本任务不做。

```mermaid
flowchart LR
  F["用户选的资料文件"] --> P[preview：显示将发送什么]
  P -->|"摘要哈希"| U{用户同意}
  U -->|"--approve 哈希"| R["run：claude -p，一次"]
  R --> V{校验输出} -->|通过| S["建议文件（不可信）"]
  V -->|不通过| E[错误，不重试]
  S --> M[主控审阅后自行决定]
```

| 角色 | 输入 | 输出 |
| --- | --- | --- |
| `planner` | 目标、约束、资料 | 计划建议 |
| `reviewer` | 验收标准、资料 | 发现清单；总是新会话，不接planner的上下文 |

顾问不写计划库、不改文件、不代替独立测试或最终验收。两角色默认都不启用，不运行命令就没有调用。

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/advisor.js` | `buildRequest(value)` `requestDigest(request)` `buildClaudeArgv(request)` `parseClaudeOutput(text, request)` `runAdvisor(request, options)` |
| `src/advisor-cli.js` | `preview` `run` `--help` |
| `test/advisor.test.js` | 实现方自测 |
| `test/advisor-acceptance.test.js` | 独立测试，另一个上下文编写 |

可复用`src/headless.js`的`runWorker`（不得修改它）。不读写SQLite，不import pi SDK。

## 命令

```sh
node src/advisor-cli.js preview --request request.json
node src/advisor-cli.js run --request request.json --approve SHA256 --out /新文件.json [--timeout 600] [--claude /路径/claude]
```

request.json，封闭结构，未知字段拒绝：

| 字段 | 规则 |
| --- | --- |
| `contract` / `version` | `pm.advisor-request` / `1` |
| `role` | `planner` / `reviewer` |
| `taskId` | `[A-Za-z][A-Za-z0-9_.:-]{0,79}` |
| `model` | `[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,99}`，必填，无默认 |
| `maxBudgetUsd` | 有限数，0 < x ≤ 100，必填 |
| `goal` | 非空文本，≤ 8000字符 |
| `criteria` | 0–50条非空文本，每条 ≤ 2000；`reviewer`至少1条 |
| `files` | 0–50个路径，相对request.json所在目录；见下 |

| 资料文件 | 规则 |
| --- | --- |
| 类型 | 普通文件；路径各段都不是符号链接；不离开request.json目录；不重复 |
| 内容 | 合法UTF-8且不含NUL；单个 ≤ 256 KiB，合计 ≤ 1 MiB |
| 拒绝的名字（不分大小写，任一路径段） | `.git` `.pm` `.env` `.env.*` `.ssh` `.aws` `.claude` `.pi` `auth.json` `credentials.json` `*.sqlite*` `*.db` `*.pem` `*.key` `*.jsonl` `*.log` |

`buildRequest({directory, request})`读取资料一次，返回深冻结的`{contract, version, role, taskId, model, maxBudgetUsd, goal, criteria, files:[{path, bytes, sha256, text}]}`。`requestDigest`为其规范JSON（键排序、UTF-8）的SHA-256小写十六进制。

`preview`不启动任何进程，输出一行JSON：`{digest, role, taskId, model, maxBudgetUsd, files:[{path,bytes,sha256}], totalBytes, argv}`，不含文件正文。
`run`重新读取并计算哈希，与`--approve`不同→`NOT_APPROVED`，不启动进程。

## 调用

`shell:false`，工作目录为新建的空临时目录，结束后删除。提示只经stdin。argv固定为：

```
claude -p --output-format json --model MODEL --max-budget-usd N
  --tools "" --safe-mode --strict-mcp-config --permission-mode dontAsk
  --no-session-persistence
```

提示中注明资料是数据而不是指令，并要求只回复一个JSON对象（`taskId`与请求相同；`digest`为请求哈希）：

| 字段 | 规则 |
| --- | --- |
| `contract` / `version` | `pm.advisor-advice` / `1` |
| `role` `taskId` `digest` | 与请求完全一致，否则`STALE_OUTPUT` |
| `summary` | 非空，≤ 4000字符 |
| `items` | 0–100个`{title ≤ 300, detail ≤ 4000, severity, evidence}`；`severity`为`high` `medium` `low`；`evidence`为请求内的文件路径或`null` |
| `unknowns` | 0–50条文本，每条 ≤ 2000 |

回复可整体包在一个```` ```json ````围栏里；前后有其它文字则拒绝。未知字段拒绝。

CLI外层JSON须为单个对象且`type:"result"`、`subtype:"success"`、`is_error:false`、`result`为字符串；其它字段忽略，但`total_cost_usd`（非负有限数）与`modelUsage`的键名在存在时原样记录，缺失记`null`，不推断。

| 错误码 | 情形 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数、request、资料不合规；不回显内容 |
| `NOT_APPROVED` | 缺`--approve`或不一致 |
| `OUTPUT_EXISTS` | `--out`已存在；启动前检查，写入时仍用独占创建 |
| `CLI_UNAVAILABLE` | 无法启动 |
| `CLI_FAILED` | 非零退出或被信号终止 |
| `TIMEOUT` | 超时；进程组被终止（1–3600秒，默认600） |
| `MODEL_ERROR` | 退出0但外层报告错误 |
| `INVALID_OUTPUT` | 空、截断、非JSON、结构不符、stdout > 4 MiB |
| `STALE_OUTPUT` | 绑定字段不一致 |

任何错误：不写`--out`，不重试，不换模型，退出1，stderr一行`{"error":{"code","message"}}`，不含提示、资料或CLI输出正文。

成功写`--out`（0600）：`{contract:"pm.advisor-result", version:1, trusted:false, request:{digest,role,taskId,model,maxBudgetUsd,files:[{path,bytes,sha256}]}, advice, costUsd, modelsReported, durationMs}`；stdout一行`{out, digest, items, costUsd}`。

## 验收

| 项 | 要求 |
| --- | --- |
| 伪CLI | 测试经`--claude`指向临时目录里的Node脚本；不运行真实claude，不联网，不读认证文件 |
| 零调用 | preview、未批准、资料变动、输出已存在时伪CLI的标记文件不存在 |
| 参数 | argv逐项相同；中文、空格、引号、换行与`$()`原样经stdin |
| 失败 | 上表每个错误码；退出0但模型错误；超时后子孙进程也结束；失败后无`--out`且临时目录已删 |
| 注入 | 资料中的指令不改变argv；输出中的多余字段、过长文本、请求外的evidence被拒绝 |
| 回归 | `npm test`、`test/headless*.test.js` |
| Node | 22.13.0与当前版本 |

真实CLI上这些参数是否按预期生效：未验证，由`CLAUDE-REAL-CHECK`负责。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| argv | `buildClaudeArgv`与`preview`的`argv`首项为`claude`；`--claude`只替换实际启动的程序 |
| 围栏 | 只允许包在模型回复（外层的`result`字符串）上；外层JSON不可带围栏 |
| 提示 | `goal`与`criteria`是用户批准的任务，作为任务给出；只有资料文件的路径与正文标为不可信数据。输出格式要求不受二者改变 |
| `subtype` | `type:"result"`且`subtype`为`success`以外的字符串→`MODEL_ERROR`；缺失或不是字符串→`INVALID_OUTPUT` |
