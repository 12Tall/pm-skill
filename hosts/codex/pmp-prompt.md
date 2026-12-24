---
description: 旁路记录需求到 pm-skill 暂存区，由独立模型梳理计划与冲突并在当前任务结束后生效
argument-hint: "<需求内容>"
---

立即把用户通过 `/pmp` 提出的需求 `$ARGUMENTS` 旁路记录到当前项目计划库，严禁打断当前正在执行的任务（M9）：

1. 执行旁路录入与后台独立模型分析：
   ```sh
   node <技能目录>/src/pmp-cli.js capture --project "$PWD" --source direct:user:pmp:codex --text "$ARGUMENTS"
   ```
2. 仅简短回复“已旁路录入并启动独立模型梳理，将在当前任务结束或中断后生效”，然后继续原任务。
3. 当前任务结束或中断时，检查并应用无冲突提案：
   ```sh
   node <技能目录>/src/pmp-cli.js apply --project "$PWD" --actor codex-end
   ```
   若返回 `needsConfirmation` 非空，展示冲突整改说明并请用户确认是否带 `--confirm-conflicts` 应用。
