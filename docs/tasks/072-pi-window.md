# T-072：pi按每个模型的上下文窗口计算70%压缩点

来源：`U-HOST-WINDOW-1M`、`U-PI-WINDOW-OK`；计划项`P032-PI-WINDOW`。

```mermaid
flowchart LR
  P["pi --mode rpc：列出模型与窗口"] --> C["按窗口计算reserveTokens"] --> J["打印JSON"]
  C -->|"--write"| S["合并进项目 .pi/settings.json"] --> R["pi按原有机制自动压缩"]
```

pi 1.8.0在`用量 > 窗口 − reserveTokens`时自动压缩，`reserveTokens`可按模型设置。每session最多5次的扩展`hosts/pi/compaction-guard.js`不变。

## 1. 计算

$$H=\lceil 0.7W\rceil,\qquad reserveTokens = W-H+1$$

用整数运算，不用浮点：`H = ceil(7W/10)`。用量达到H时压缩，H−1时不压缩。

| 窗口W | H | reserveTokens |
| --- | --- | --- |
| 272000 | 190400 | 81601（与现有设置相同） |
| 500000 | 350000 | 150001 |
| 1000000 | 700000 | 300001 |

| pi给出的`contextWindow` | 处理 |
| --- | --- |
| 正的安全整数 | 按它计算，`source:"provider"` |
| 没有此字段、`null`或0 | 按1000000计算，`source:"default"`，并列入`needsWindow` |
| 其它（负数、小数、字符串等） | 整个命令失败，`INVALID_MODEL_LIST` |

纯函数导出自`hosts/pi/compaction-settings.js`：`reserveTokensFor(window)`，非正安全整数→`INVALID_ARGUMENT`；`buildCompactionOverrides(models)`。

## 2. 命令

```sh
node hosts/pi/compaction-settings.js [--pi COMMAND] [--model PROVIDER/ID]...
node hosts/pi/compaction-settings.js --write --project DIR [--pi COMMAND] [--model PROVIDER/ID]...
node hosts/pi/compaction-settings.js --help
```

| 项 | 规则 |
| --- | --- |
| 取得模型 | 启动`COMMAND --mode rpc --no-session --no-extensions --no-skills`（默认`pi`），不经shell，工作目录为新建的空临时目录，用后删除；只发送一条`{"id":…,"type":"get_available_models"}`；收到对应应答后关闭stdin并结束进程 |
| 不做 | 不发提示词，不调用模型，不读取pi的认证、`models.json`或全局设置 |
| 时限 | 30秒→`PI_TIMEOUT`；无法启动或先退出→`PI_UNAVAILABLE`；应答失败或形状不对→`INVALID_MODEL_LIST`。任何结果都不留下子进程 |
| `--model` | 可重复；只处理这些模型；重复或不在列表中→`INVALID_ARGUMENT`/`MODEL_NOT_FOUND`；省略则处理全部 |
| 输出 | `{"threshold":0.7,"models":[{"model","contextWindow","triggerAt","reserveTokens","source"}],"needsWindow":[...],"settings":{"compaction":{"modelOverrides":{"PROVIDER/ID":{"reserveTokens":N}}}},"written":null或绝对路径}`；按`model`码点排序；重复模型→`INVALID_MODEL_LIST` |
| 错误 | 同仓库其它CLI：`{"error":{"code","message"}}`，退出1，消息不含pi的原始输出 |

| `--write` | 规则 |
| --- | --- |
| 目标 | `DIR/.pi/settings.json`；`--project`与`--write`必须同时出现；`DIR`须是已有目录 |
| 合并 | 只设置所选模型的`reserveTokens`；其它键、其它模型、同一模型的`keepRecentTokens`原样保留；没有文件则新建。不设置`compaction.enabled` |
| 拒绝 | 文件不是JSON对象，或`compaction`、`modelOverrides`、模型项不是对象→`INVALID_SETTINGS`；`.pi`或文件是符号链接→`UNSAFE_PATH`；都不改动文件 |
| 写入 | 先写同目录临时文件再改名，保留原文件权限；2空格缩进加换行；内容相同则不重写；失败时不留临时文件 |

## 3. 默认100万的限制（必须写进文档）

| 情形 | pi 1.8.0的实际行为 |
| --- | --- |
| `needsWindow`里的模型 | pi对窗口为0的模型不做阈值压缩；还要在pi的`models.json`里给它写`contextWindow: 1000000`，`reserveTokens`才会生效。本命令不改该文件 |
| `models.json`里自定义模型没写窗口 | pi自己按128000处理并这样报告；本命令无法分辨，按128000计算；真实窗口更大时请写明 |
| 真实窗口小于100万却用了默认值 | 压缩过晚，可能先超出上下文 |
| 全局设置 | 项目与全局设置合并；项目里写明的同一模型优先 |
| 以后新增的模型或窗口变化 | 重新运行；已打开的session用`/reload` |

## 4. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/compaction-limit.md` | “启用pi”：命令、公式、上表；`70%触发`改为按模型窗口 |
| `docs/runtime-onboarding.md` `README.md` `SKILL.md` `docs/testing.md` | 只改有关之处 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `hosts/pi/compaction-settings.js` `test/pi-window.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/pi-window-acceptance.test.js`：各表各行，只用公开CLI与导出，用模拟pi命令 |

不改`.pi/`、`hosts/pi/compaction-guard.js`；本仓库的`.pi/settings.json`由主智能体用本命令更新。不运行真实pi，不调用模型，只用合成临时目录。核心模块不得import pi SDK。

## 复核后的补充

| 项 | 决定 |
| --- | --- |
| `--help`的内容 | 列出`--pi`、`--model`、`--write`、`--project`即可，不必列出`--help`自己；不启动pi |
| 并发保存 | 写好临时文件后、改名前，再核对`settings.json`仍是读取时的那一份（原来没有则仍没有）；已变→`INVALID_SETTINGS`，不改动。然后用一次改名替换；不移走原文件，不用硬链接，不建保留文件 |
| 已知限制（写进文档） | 别的程序恰好在最后一次核对与改名之间保存时，它的修改会被覆盖；运行`--write`时不要同时编辑该文件 |
| pi先退出 | 以进程`exit`为准，不等被后代占用的管道；已输出的完整有效应答仍须采用；否则`PI_UNAVAILABLE`，不等到30秒 |
