# Claude只读顾问（可选）

让Claude CLI给出规划建议或复核意见。默认不启用：不运行下面的命令，就没有任何调用。

| Claude顾问真实核验（2026-12-08） | 结果 |
| --- | --- |
| 条件 | Linux x64；Claude Code 2.1.339；`claude-sonnet-5-5`；`reviewer`；一个合成文件；调用一次，费用约0.018美元 |
| 已看到 | 未批准的哈希不启动CLI；参数与预览相同，提示只经stdin；1轮、没有工具调用；没有钩子或MCP进程；没有打开任何技能或说明文件；没有新的会话记录；临时目录已删 |
| CLI自己仍会 | 读取用户设置与登录信息，更新`~/.claude.json`；没有沙箱，使用当前用户权限 |
| 未验证 | 已配置钩子或网络型MCP时的屏蔽；费用上限真正触发；`planner`；其它版本与系统 |

```mermaid
flowchart LR
  R[request.json + 资料] --> P[preview] --> U{你同意?} -->|"哈希"| C["run：调用一次"] --> A[建议文件]
```

| 角色 | 用途 |
| --- | --- |
| `planner` | 规划建议 |
| `reviewer` | 按`criteria`复核，总是新会话 |

```json
{"contract": "pm.advisor-request", "version": 1, "role": "reviewer", "taskId": "TASK-1",
 "model": "opus", "effort": "high", "maxBudgetUsd": 1, "goal": "复核这个模块",
 "criteria": ["错误输入都有明确的错误码"], "files": ["src/a.js"]}
```

```sh
node src/advisor-cli.js preview --request request.json
node src/advisor-cli.js run --request request.json --approve 预览给出的digest --out /新文件.json
```

| 项 | 说明 |
| --- | --- |
| 会发送什么 | `goal` `criteria`与`files`的全文；`preview`列出文件、大小、哈希和完整命令，不启动进程 |
| 同意之后文件变了 | 哈希不同→`NOT_APPROVED`，不调用 |
| 资料 | 相对`request.json`所在目录；至多50个，单个≤256 KiB，合计≤1 MiB |
| 拒绝的资料 | `.git` `.pm` `.env` `.ssh` `.claude` `.pi`、凭据、密钥、数据库、`.jsonl`、`.log`、符号链接；只按名字判断，正文里的秘密要自己检查 |
| Claude的权限 | 请求关闭全部工具、钩子、MCP和会话保存；在空临时目录运行 |
| 强度 | 可选`effort`：`low` `medium` `high` `xhigh` `max`；紧跟`--model`传给CLI，并进入摘要哈希与预览argv |
| 费用 | `maxBudgetUsd`传给CLI；失败不重试、不换模型或强度 |
| 结果 | `trusted:false`的建议；不写计划库，不代替独立测试和验收 |
| 未验证 | Claude CLI真实`--effort`调用、各模型在不同强度下的表现 |

省略`effort`时，规范化请求、摘要哈希、预览argv和实际argv与原接口逐项相同。配置中的`via: advisor`不代替本次调用同意。

| 错误 | 含义 |
| --- | --- |
| `CLI_UNAVAILABLE` / `CLI_FAILED` / `TIMEOUT` | 无法启动 / 异常退出 / 超时（默认600秒，`--timeout`） |
| `MODEL_ERROR` | CLI正常退出但报告错误 |
| `INVALID_OUTPUT` / `STALE_OUTPUT` | 回复不合格式（包括命令输出被截断） / 与本次请求不符 |
| `OUTPUT_EXISTS` | `--out`须是新文件 |

契约：[T-039][h-039-claude-advisor]。测试：

```sh
node --test test/advisor.test.js test/advisor-acceptance.test.js
```

[h-039-claude-advisor]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/039-claude-advisor.md
