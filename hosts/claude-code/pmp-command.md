---
description: 旁路记录需求并由独立模型后台梳理计划与冲突（不打断当前任务，结束后生效）
---

将用户需求 `$ARGUMENTS` 立即通过 `/pmp` 旁路录入计划库，由独立模型在后台梳理相关计划并生成暂存提案：

1. 运行命令立即入库并触发后台分析（不阻塞当前任务）：
   ```sh
   node <技能目录>/src/pmp-cli.js capture --project "$PWD" --source direct:user:pmp:claude --text "$ARGUMENTS"
   ```
2. 向用户简短确认原话已旁路暂存、独立模型正在后台梳理，**不要**修改正在进行的任务计划或切换当前工作目标；待当前任务结束或中断后，再通过 `Stop` 钩子或 `pmp-cli.js apply` 生效。
