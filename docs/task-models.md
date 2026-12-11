# 按任务类型配置模型或命令

```mermaid
flowchart LR
  A[推荐 recommended；可选 team / current] --> D[defaults v3]
  D --> S[逐类展示8项]
  S --> X{用了agents?}
  X -->|是| V[逐条原样展示命令]
  X -->|否| U[用户答复]
  V --> U
  U -->|修改| S
  U -->|明确同意| P[propose → confirm]
  P --> R[model / run / jobs / queue]
```

| 首次配置 | 规则 |
| --- | --- |
| 默认值 | 只是候选 |
| 推荐 | 先推荐`recommended` |
| 用户选择 | `recommended`、`team`、`current` |
| 展示 | 再逐类展示8项 |
| `confirm` | 只有用户明确同意当前候选后才能执行 |
| 任务类型 | 由派工者明确填写，或用`kind.set`登记到计划节点 |
| `kind-suggest` | 只做关键词建议；不登记类型；不被派工入口自动采用 |

## 三种第3版候选

| preset | `taskModels` | `evolution` | 适用 |
| --- | --- | --- | --- |
| `recommended`（推荐） | [两档固定值](#recommended推荐两档)；`hosts:["*"]` | `null` | 任意智能体到项目都不用重新配置 |
| `team`（默认） | 下表默认值 | 本仓库自进化的3个模型 | 分角色工作 |
| `current` | 8类均为`via: host`且模型/强度为`null` | `null` | 全部使用当前主会话 |

```sh
node src/cli.js defaults --host claude-code --preset recommended > runtime-recommended-v3.json
node src/cli.js defaults --host claude-code --preset team > runtime-v3.json
node src/cli.js defaults --host claude-code --preset current > runtime-current-v3.json
```

`current`不表示技能知道当前模型：技能既不知道，也不能切换主会话模型或强度。即使选择`current`，`write`与`test`仍用不同的新会话，`confirm`仍用全新会话。

## `recommended`推荐两档

| 档 | `kind` | `via` | 固定值 | 同等水平对照（宿主自己的模型） |
| --- | --- | --- | --- | --- |
| 强 | `understand` `design` `plan` `confirm` | `host` | `provider/model=null`，`effort=high` | Claude：`claude-opus-5-5` `high`；OpenAI：`gpt-6-astra` `max`；Gemini等：自身模型`high` |
| 标准 | `write` `test` `conclude` | `pi` | `openai-codex/gpt-5.6-sol` `medium` | — |
| 标准 | `review` | `pi` | `openai-codex/gpt-6-astra` `medium` | — |

| 规则 | 说明 |
| --- | --- |
| 免重配 | `hosts:["*"]`：Claude Code、pi、Antigravity CLI或其它宿主`check`都通过；换宿主不重新`propose` |
| 强档模型 | 配置只固定强度；模型就是到场宿主自己的。对照表是推荐，技能不切换、不核验 |
| `"*"` | 只能是`hosts`的唯一元素 |
| 修改 | 任何一格可改；改后仍须重新`propose`+`confirm` |

## `team`的8类默认值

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

`defaultTaskModels(host)`保持上述含义；默认值不是批准。

## 第3版结构

| 第3版结构 | 规则 |
| --- | --- |
| 配置根对象 | 第3版候选的完整根对象 |
| ├─&nbsp;`schemaVersion` | 固定`3` |
| ├─&nbsp;`hosts` | 1–16个宿主名；多个宿主都列在这里；新增宿主须重新提案并确认 |
| ├─&nbsp;`compaction` | 阈值固定`0.7`；只是能力声明 |
| ├─&nbsp;`agents` | 0–16个用户登记的命令智能体 |
| ├─&nbsp;`taskModels` | 恰好8类 |
| └─&nbsp;`evolution` | `null`或本仓库自进化的`scheduler/implementer/tester` |

第3版没有`host`、`dispatchMode`或根级`scheduler/implementer/tester`。

## `via`边界

| `via` | 含义 | 无头入口 |
| --- | --- | --- |
| `pi` | 无头pi | 可运行；省略`cli`等于`pi`，默认`bwrap` |
| `agent` | 用户登记的任意命令 | 可运行；无本工具沙箱 |
| `host` | 当前宿主主会话 | `KIND_NOT_HEADLESS` |
| `advisor` | Claude只读顾问 | `KIND_NOT_HEADLESS`；不会自动调用顾问 |

`advisor`只允许`understand`、`design`、`plan`、`review`、`conclude`、`confirm`。顾问每次调用仍须用户单独同意。

## 登记任意命令

下面的`my-agent`是**虚构名称**；参数须以该工具自己的文档为准，不表示真实工具已核验：

```json
{
  "agents": {
    "my-agent": {
      "commands": {
        "read-only": ["my-agent", "run", "--provider", "{provider}", "{prompt}"],
        "write": ["my-agent", "run", "--model", "{model}", "--effort", "{effort}"]
      }
    }
  }
}
```

| 项 | 规则 |
| --- | --- |
| 名称 | 小写字母/数字/连字符，1–40字符 |
| 模式 | `read-only`、`write`中的一个或两个；模式名只用于选命令，不证明权限 |
| 命令 | argv数组，不经过shell；首项不能含占位符 |
| `{prompt}` | 最多一个，且必须独占整个argv元素；没有时任务说明走stdin |
| `{provider}` `{model}` `{effort}` | 可嵌入元素、可重复，按字面替换一次 |
| 其它花括号 | 原样保留 |

登记后，把每条命令**原样**给用户看并获得明确答复。`taskModels`使用时写：

```json
{"via":"agent","agent":"my-agent","provider":"vendor","model":"model-id","effort":"high"}
```

## 自定义命令安全

| 风险 | 处理 |
| --- | --- |
| 沙箱 | 自定义命令没有本工具的`bwrap`沙箱；权限由那个工具控制 |
| 配置留存 | 命令会存入计划数据库，也可能出现在备份中；不要写密钥、token或其它凭据 |
| 进程参数 | 使用`{prompt}`时任务说明进入进程参数，本机其它用户可能看见；不用占位符则经stdin传入 |
| `read-only` | 只是选择对应命令；本工具不能保证它只读 |
| 支持程度 | pi与Claude Code仅按现有记录说明实测范围；其它智能体“可按此配置，未实测”，不能写“已支持” |

## 会话隔离

```mermaid
flowchart LR
  W[write新会话] --> T[test另一个新会话] --> C[confirm全新会话]
```

| 阶段 | 规则 |
| --- | --- |
| `write` / `test` | 不同会话；测试者不看实现者对话 |
| `confirm` | 全新会话；只给需求、最终改动和证据 |
| `host` / `current` | 当前模型不同或未知时告诉用户，由用户切换；不得声称技能已切换 |

## 按类型或计划节点运行

```sh
node src/headless-cli.js run --cwd /repo --out /tmp/a.txt \
  --kind write --project /project --mode write --prompt-file task.txt
```

计划节点须先登记类型；派工时读取登记值，不根据标题、分类或说明猜测。完整门禁与任务说明见[按计划任务派工](node-dispatch.md)。

```sh
node src/headless-cli.js run --node T-001 --project /project \
  --cwd /repo --out /tmp/node.txt --mode write
```

任务文件中的`cli`可省略：

```json
{"jobs":[{"name":"writer","kind":"write","project":"/project","mode":"write","cwd":"/repo","promptFile":"task.txt"}]}
```

| 入口 | 解析时机 |
| --- | --- |
| `run --kind` | 启动前 |
| `run --node` | 在同一计划库读事务中检查节点、读取登记类型与运行配置 |
| `jobs` | 整份先解析；任何一项失败则全部不启动；节点计划文字只生成一次 |
| `queue` | 加入时保存解析后的pi模型或agent命令；以后修改配置不影响已入队任务；不支持`node` |

| agent情形 | 结果 |
| --- | --- |
| 命令没有对应`mode` | `AGENT_MODE_UNSUPPORTED` |
| 明确要求`bwrap` | `SANDBOX_UNSUPPORTED` |
| agent结果 | 另含`kind`、`agent`、`effort` |
| 命令没用`{effort}` | `effort`为`null` |

## 版本兼容

| 已确认版本 | 行为 |
| --- | --- |
| v1 | 不变；按类型选择时报`TASK_MODELS_NOT_CONFIGURED` |
| v2 | 不变；不接受`via: agent`或`null`模型 |
| v3 | 多宿主、agent命令、`current` |

不自动升级。旧版本技能读不了第3版配置，会报错。第3版配置不自动安装或启用压缩适配；当前三宿主方式见[压缩次数上限](compaction-limit.md)。
