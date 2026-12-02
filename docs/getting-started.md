# 上手：加载技能并管理一个项目

本指南对应已交付的T001–T004与T013，不启用工作区里的未验收候选。以下命令是**使用者确认范围后执行的示例**，本轮文档更新没有执行数据库示例、产品测试、模型请求或安装操作。

## 1. 取得干净的技能运行目录

要求Node.js >=22.13.0；历史验证范围是Linux x64精确22.13.0与26.13.1。核心没有外部运行时依赖，不需要`npm install`。Node版本声明不代表所有未来版本/系统已经测试。

开发工作区可能含未验收的tracked修改和untracked候选，因此**不要直接整目录复制当前工作区**。在已有本地仓库中，选择主控已经审查并交付的完整提交ID；本轮入口提交的ID以实际Git交付结果为准，不默认任意HEAD都是已验收版本，也不声称远端已有本地未推送提交。

下面是Bash示例。先替换REF与DEST；DEST的父目录应已存在，DEST必须是全新的目录。任一步失败即停止，保留现场核对，不覆盖已有安装：

```bash
set -euo pipefail
REF='<已审查交付的完整提交ID>'
DEST='/绝对路径/新的-pm-skill'
git rev-parse --verify "$REF^{commit}"
mkdir -- "$DEST"
git archive --format=tar "$REF" README.md SKILL.md package.json src config docs examples scripts test \
  | tar -xf - -C "$DEST"
```

这只从指定Git提交导出明确列出的运行、文档、示例和测试路径，不包含工作区修改、未跟踪候选、本仓库`.pm/`、开发宿主`.pi/`或开发用`AGENTS.md`。不是安装脚本或自动发布流程；本轮未实际执行导出。保留相对目录布局，不能只复制SKILL.md而漏掉代码和package.json。

路径分工：

| 路径 | 用途 |
| --- | --- |
| `<技能目录>/SKILL.md` | 智能体行为入口 |
| `<技能目录>/src/`、`package.json` | ESM核心与CLI |
| `<技能目录>/config/`、`docs/` | 配置形状示例与按需协议 |
| `<技能目录>/examples/`、`scripts/`、`test/` | 可选合成演示、种子与显式测试；加载技能不自动执行它们 |
| `<目标项目>/.pm/project.sqlite` | 被管理项目自己的数据库，须先确认数据范围与忽略规则 |
| 开发仓库的`.pm/reports/`等 | 本地开发证据，不是运行包依赖，不复制给使用者 |

## 2. 加载与无数据库检查

pi可显式加载：

```sh
pi --skill /绝对路径/新的-pm-skill/SKILL.md
```

其他工具按自己的技能规范加载完整运行目录；也可显式读取SKILL.md，通过同一CLI工作。pi→Claude Code是本仓库适配优先级，不等于已经完成两个宿主的端到端适配、模型派工或严格50%压缩验证。

先核对所用Node及两个CLI帮助。以下命令不传数据库路径；已交付版本的help不会加载SQLite或创建数据库：

```sh
SKILL_HOME='/绝对路径/新的-pm-skill'
node --version
node "$SKILL_HOME/src/project-cli.js" --help
node "$SKILL_HOME/src/cli.js" --help
```

不要把本仓库开发用模型、批准记录或宿主设置当作使用者的授权。确认实际宿主能读取文件、运行所需命令并与用户交互；不支持的自动化明确报告未验证/不支持。

## 3. 选择目标项目，读取或建档

先让使用者确认目标项目根目录、名称、目标及这次数据访问/写入范围。项目根目录必须已存在；确认其Git忽略规则排除`.pm/`，CLI不会替其他项目修改忽略规则。

```sh
PROJECT='/绝对路径/被管理的项目'
node "$SKILL_HOME/src/project-cli.js" info --project "$PROJECT"
```

- 成功：使用返回的项目身份、revision和dbPath，继续恢复；不要再次init。若该库曾由其他版本或未验收候选写入，先核对兼容性，不能假设旧程序会维护新扩展约束。
- `NOT_INITIALIZED`：查询没有建立数据库；只有用户确认建档时才执行下面的init。
- 其他错误：保留错误并核对路径/权限/版本，不把它当作未建档而重新初始化。

```sh
node "$SKILL_HOME/src/project-cli.js" init --project "$PROJECT" --name '用户确认的名称' --objective '用户确认的目标'
node "$SKILL_HOME/src/project-cli.js" brief --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" next --project "$PROJECT"
```

`init`不覆盖已有项目。被管理项目可以与技能安装目录不同；所有路径含空格时保持引号。不要把示例、种子或本仓库开发数据库导入真实项目。

## 4. 确认运行配置，不冒充自动调度

按[运行配置协议](runtime-onboarding.md)处理；`--db`必须使用上一步info返回的本项目dbPath。该CLI可能建立配置表/文件，不能把任意`--db`调用当作无副作用的路径探测。

1. 在已确认的数据范围内用`show --db <dbPath>`读取现有配置。
2. 首次使用或宿主/调度/模型改变时，按当前环境准备候选。`config/runtime.example.json`只说明形状，其开发模型和宿主不是最终用户默认批准。
3. `propose --db <dbPath> --config <新候选JSON路径>`保存pending版本，向用户展示候选和未支持项。
4. 真实答复明确同意**当前运行配置版本**后，才执行`confirm --db <dbPath> --revision <运行版本> --by <用户标识> --evidence <真实答复或引用>`。不把示例文本当确认，不反复询问已经确定且未变化的选择。
5. 实际模型调用前，执行`check --db <dbPath> --host <实际宿主> --revision <运行版本>`。拒绝则不调度；通过也只证明配置一致，不证明模型可用、身份真实或宿主已经执行。

项目revision和运行配置revision互不通用。本版本**不自动调度或切换模型**；有外层调用能力时仍须满足具体任务/模型/范围/预算授权。撤销用`revoke`，之后恢复须重新提案确认；字段和完整命令见运行配置协议。

## 5. 原话 → 澄清 → 计划 → 核对

恢复时先读brief与next，只按需查局部tree、input原文和少量history；truncated=true不等于未列出条目不存在。歧义一次问一个，不把建议或工具结果改标为用户确认。

准备`<目标项目>/.pm/`下一个尚未占用的批次文件；先读取最新项目revision，并替换下面全部示例ID、原话、来源、标题与版本。它只是结构模板，不是真实批准或可直接重放的批次：

```json
{
  "expectedRevision": 1,
  "actor": "planner",
  "reason": "保存实际来源并整理待澄清计划",
  "changes": [
    {"op":"input.add","id":"U-EXAMPLE","kind":"user","text":"<逐字引用本轮用户原话>","source":"<可追溯对话引用>"},
    {"op":"question.add","id":"Q-EXAMPLE","text":"<一个尚未得到答案的问题>","inputId":"U-EXAMPLE"},
    {"op":"node.add","id":"P-EXAMPLE","title":"<候选工作项>","category":"需求","state":"blocked","inputId":"U-EXAMPLE","questionIds":["Q-EXAMPLE"]}
  ]
}
```

```sh
node "$SKILL_HOME/src/project-cli.js" apply --project "$PROJECT" --file "$PROJECT/.pm/change.json"
node "$SKILL_HOME/src/project-cli.js" brief --project "$PROJECT"
node "$SKILL_HOME/src/project-cli.js" next --project "$PROJECT"
```

input.add保留原话；fact.set区分confirmed/observed/proposed。收到真实回答后先保存该user输入，再question.answer关联它；有未答问题的节点不能进入in_progress/done。变更在同一事务中执行，失败不报成功；STALE_REVISION需重读相关数据、复核变更，不只改版本数字盲重试。

节点完成须实际验收及证据，done后代也必须完成或取消；parent仅是分类树关系，不当作依赖。完整字段和状态门禁按需读[项目数据协议](project-database.md)，不添加API未声明字段。

## 6. 工作量与进度

按[工作量协议](workload.md)提出叶子1/2/3/5/8点建议，展示理由；只有用户真实确认后才应用workload.confirm。8点优先建议拆分；点数不是工时，父级不重复计权。

```sh
node "$SKILL_HOME/src/project-cli.js" workload --project "$PROJECT" --id '<实际叶子ID>'
node "$SKILL_HOME/src/project-cli.js" progress --project "$PROJECT"
```

只对ready结果显示完整百分比。missing_weights、scope_conflict、empty如实说明；不将已知部分相除冒充全项目进度，不给缺项默认点数。验收完成的done叶子才计完成量，明确取消项排除并保留原因，100%不等于全部产品目标交付。

## 7. 可选验证与尚未可用功能

如需验证已交付的纯数据清单模块，在所选干净技能目录显式运行以下两套测试；它们不代替CLI/数据库/宿主整体验收，历史结果不预报为这次运行结果：

```sh
cd "$SKILL_HOME"
node --test --test-reporter=tap test/evidence-inventory.test.js test/evidence-inventory-acceptance.test.js
```

其他套件另行确认范围，尤其合成SQLite创建权限。不要在混有候选的开发树中用npm test或通配发现把旧受阻模块一起执行。基础功能历史范围见[T004报告](reports/004-node-compatibility.md)；T013仅验证给定清单声明，不读取真实文件或授予执行许可，详见[API说明](evidence-inventory.md)。

需要专门问题/风险台账、真实HTML导出、自动派工、依赖图等时，保存需求并明确当前限制，再确认后续范围；不能调用未验收候选冒充可用。已有合成HTML样稿的有限验收也不意味着运行包提供正式界面或真实数据导出。

本轮没有替使用者创建项目、确认模型/权重、访问数据库或执行示例。是否实际采用这些操作，仍由使用者的目标和授权决定。
