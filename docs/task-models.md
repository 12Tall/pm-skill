# 按任务类型配置模型

```mermaid
flowchart LR
  D[defaults] --> S[逐类展示8项]
  S --> E[用户修改]
  E --> P[propose]
  P --> U{用户明确同意?}
  U -->|否| E
  U -->|是| C[confirm]
  C --> R[run / jobs / queue 按kind解析]
```

默认值只是候选；没有用户对当前8项的明确答复，不得`confirm`或据此派工。任务类型由派工者明确填写，工具不自动判断。

## 8类默认值

| 顺序 | `kind` | 默认 `via` | provider/model | effort |
| ---: | --- | --- | --- | --- |
| 1 | `understand` | Claude Code=`host`；其它=`advisor` | `anthropic/claude-opus-5-5` | `high` |
| 2 | `design` | 同上 | `anthropic/claude-opus-5-5` | `high` |
| 3 | `plan` | 同上 | `anthropic/claude-opus-5-5` | `high` |
| 4 | `write` | `pi` | `openai-codex/gpt-5.6-sol` | `high` |
| 5 | `test` | `pi` | `openai-codex/gpt-5.6-sol` | `high` |
| 6 | `review` | `pi` | `openai-codex/gpt-6-astra` | `high` |
| 7 | `conclude` | `pi` | `openai-codex/gpt-6-astra` | `high` |
| 8 | `confirm` | Claude Code=`host`；其它=`advisor` | `anthropic/claude-opus-5-5` | `high` |

```sh
node src/cli.js defaults --host claude-code > runtime-v2.json
node src/cli.js propose --db /project/.pm/project.sqlite --config runtime-v2.json
# 逐项展示并得到明确答复后：
node src/cli.js confirm --db /project/.pm/project.sqlite --revision 1 --by USER --evidence '真实答复'
node src/cli.js model --db /project/.pm/project.sqlite --host claude-code --revision 1 --kind write
```

`defaults`不打开数据库。第2版保留`scheduler`、`implementer`、`tester`供自进化循环使用；它们不覆盖`taskModels`。

## `via`边界

| `via` | 含义 | 必须遵守 |
| --- | --- | --- |
| `pi` | 无头pi | `run/jobs/queue`可按`kind`解析；模型不可用时原样失败，不换模型或强度 |
| `host` | 当前宿主主会话 | 技能不能切换主会话模型或强度；当前值不同或未知时告诉用户，由用户切换；不得声称已切换 |
| `advisor` | Claude只读顾问 | 只看用户批准的文件、没有工具；**每次调用**都须用户同意，运行配置确认不代替本次同意 |

`advisor`只允许`understand`、`design`、`plan`、`review`、`conclude`、`confirm`。

## 会话隔离

```mermaid
flowchart LR
  W[write会话] --> X[只交付改动与证据]
  X --> T[test新会话]
  T --> Y[测试证据]
  Y --> C[confirm全新会话]
```

| 阶段 | 规则 |
| --- | --- |
| `write` / `test` | 使用不同会话；测试者不看实现者对话 |
| `confirm` | 总用全新会话，不带前面步骤的对话；Claude Code中由用户新开会话 |
| 给`confirm`的材料 | 只给需求、最终改动和证据 |

## 强度

| 项 | 规则 |
| --- | --- |
| 可选值 | `low` `medium` `high` `xhigh` `max` |
| 含义 | 传给对应CLI的请求，不是本工具对实际推理强度的证明 |
| 不支持某级 | 由CLI处理，可能报错，也可能改用别的级别（未验证）；本工具自己不降级、不替换，也不核验实际强度 |
| 未提供 | 旧的pi/顾问参数、摘要和结果形状保持不变 |

真实模型在各强度下的表现、Claude CLI真实`--effort`调用尚未验证。

## 按类型运行

```sh
node src/headless-cli.js run --cwd /repo --out /tmp/a.txt \
  --kind write --project /project --mode write --prompt-file task.txt
```

任务文件用`kind`+绝对`project`代替`model`：

```json
{"jobs":[{"name":"writer","cli":"pi","kind":"write","project":"/project","mode":"write","cwd":"/repo","promptFile":"task.txt"}]}
```

| 入口 | 解析时机 |
| --- | --- |
| `run` | 启动前 |
| `jobs` | 整份文件先解析；全部成功后才启动第一个任务；每轮不重解析 |
| `queue` | 加入时解析并保存`model`与`effort`；以后修改配置不影响已入队任务 |

`via`不是`pi`时报`KIND_NOT_HEADLESS`，不会自动调用顾问或启动进程。第1版已确认配置报`TASK_MODELS_NOT_CONFIGURED`；须重新提案并由用户确认，不自动升级。旧版本技能不能读取第2版配置，会报错。
