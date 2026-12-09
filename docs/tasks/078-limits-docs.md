# T-078：文档统一写明未实现与未测的能力

来源：`U-LIMITS-DOCS`；计划项`D-LIMITS-DOCS`。纯文档任务，不改代码与测试。

## 1. 目标

```mermaid
flowchart LR
  R["README“还不能做什么”<br/>完整索引，一项一行"] -->|链接| D["各文档的“限制”段<br/>细节与边界"]
  D -->|核对| C["src/ hosts/ 代码与下表事实"]
```

| 要求 | 说明 |
| --- | --- |
| 完整 | 下表每一项在README“还不能做什么”中有一行，并链接到写明细节的文档段落 |
| 准确 | 限制段与当前代码一致；已实现的不能再写成未实现，反之亦然 |
| 区分 | “未实现”（没有代码）与“未测”（有代码但没有真实运行证据）分开写 |
| 简短 | 表格优先；不复述历史经过，历史结果保留原样 |

## 2. 现状事实（主智能体已核对，作为给定事实）

| 类别 | 项 | 现状 | 详情应在 |
| --- | --- | --- | --- |
| 未实现 | 节假日、自定义工时、个人日历 | 排期与甘特图固定周一至周五09:00–17:00，所有人相同；`--continuous`为全天连续 | `docs/schedule.md` |
| 未实现 | 按语义理解任务 | 多个或零个候选须用户指定 | 现有出处 |
| 未实现 | `run`/`jobs`的运行中暂停；非Linux的暂停 | 只有Linux的`queue hold` | `docs/headless.md` |
| 已知限制 | 队列暂停 | 自己脱离会话的后台程序不冻结；agent的网络连接可能断开，未逐一实测 | `docs/headless.md` |
| 未实现 | pi、Antigravity CLI、Claude Code以外宿主的压缩上限 | 使用者按`docs/compaction-limit.md#扩展到其它宿主`自行扩展 | `docs/compaction-limit.md` |
| 未测 | Antigravity CLI 1.5.26 | 自动发现、派工、队列暂停未测（账号额度用完，429）；70%的实际触发、新session用现场继续未测 | `docs/runtime-onboarding.md`、`docs/compaction-limit.md` |
| 未测 | 系统 | 只验证Linux x64、Node 22.13.0与26.13.1；Windows、macOS未验证 | README“运行要求与验证范围” |
| 未测 | 其它宿主 | Codex及pi、Claude Code、Antigravity CLI以外的宿主未测 | `docs/runtime-onboarding.md` |
| 仅API | README“现在能做什么”中标为仅API的项 | 不重复列出；README“还不能做什么”加一行指向该表 | README |

已通过（不能写成未测）：pi 1.8.0与Claude Code 2.1.340的自动发现和派工；Claude Code队列暂停；Claude Code 2.1.339/2.1.340压缩第6次取消与新session恢复；pi按模型窗口的70%设置。

## 3. 读写范围

| 可改 | 只读 |
| --- | --- |
| `README.md`、`SKILL.md`、`docs/*.md`（不含`docs/tasks/`、`docs/reports/`） | 其余全部 |

必须检查并按需更新的段落：README“还不能做什么”；`docs/host-protocol.md`“未实现或未验收的宿主能力”（现含过时的50%与暂停表述；保留它只描述该协议模块本身的边界，并链接现状）；`docs/schedule.md`、`docs/headless.md`、`docs/compaction-limit.md`、`docs/runtime-onboarding.md`的限制段；`SKILL.md`中对应的限制说明。其它文档里与第2节矛盾的句子也改，但不扩写。

## 4. 验收

| 检查 | 方法 |
| --- | --- |
| 第2节每项都在README有一行且链接可达 | 主智能体逐项核对 |
| 相对链接与锚点 | 主智能体链接检查，0坏链 |
| 内容与代码一致 | astra只读审1轮，只看改动 |
| 文档相关测试 | `npm test`、`npm run test:entrypoints`，两版Node |

输出：改动文件清单；每个改动段一行说明；发现第2节与代码不符之处单独列出，不自行改第2节。
