---
description: 旁路记录需求并由独立模型后台梳理计划与冲突（当前任务结束或中断后生效）
---

1. 立即执行命令将用户需求旁路写入 `.pm/project.sqlite` 暂存区并启动后台独立模型分析：
   ```sh
   node <技能目录>/src/pmp-cli.js capture --project "$PWD" --source direct:user:pmp:agy --text "<用户需求>"
   ```
2. 向用户简短确认原话已暂存，保持当前进行中任务不被打断（M9）。
3. 当当前任务结束或被用户中断时，运行以下指令使无冲突提案生效（冲突或涉及活动节点的提案需用户确认）：
   ```sh
   node <技能目录>/src/pmp-cli.js apply --project "$PWD" --actor agy-end
   ```
