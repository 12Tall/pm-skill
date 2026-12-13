# 测试入口

```mermaid
flowchart LR
  R[已审查的提交] -->|git archive| E[全新的干净目录] --> T["明确的测试入口"] --> L["记录：版本、命令、cwd、退出码、输出"]
  D[脏的开发工作区] -. 不直接测试 .-x T
```

要求Node.js ≥ 22.13.0；内置测试运行器 + TAP；不需要`npm install`。

## 入口

| 命令 | 用途 | 固定文件 |
| --- | --- | --- |
| `npm test` | 默认回归 | 10个核心/清单测试 + 入口自测 + 可移植性检查 |
| `node scripts/test-full.js` | 全量：CI同参数套件 + 干净导出跑5个旅程，单一汇总 | 自动发现套件 |
| `node --test test/*.test.js` | 非支持入口；5个旅程按设计拒绝缺少显式配置 | 不作全量验收 |
| `npm run test:entrypoints` | 入口契约 | `test/test-entrypoints.test.js`、`test/test-entrypoints-acceptance.test.js` |
| `npm run test:journey` | 合成旅程 | `test/skill-journey-acceptance.test.js` |
| [CI 分级矩阵](ci-matrix.md) | 手动矩阵、TAP 分类与已知失败基线 | `.github/workflows/ci-matrix.yml` |
| `node --test --test-reporter=tap test/evolved/*.test.js` | 自进化新增的测试 | `test/evolved/` |
| [结构化优先检查](../AGENTS.md) | 文字段落、列表项、表格单元格≤120码点（跳过frontmatter）、基线只降 | `test/prose-lint.test.js`、`test/docs-prose.test.js` |
| [无头与自进化测试](evolution.md#测试) | 无头、jobs、循环 | 六个文件 |
| [HTML视图测试](html-view.md#范围) | 快照、页面、导出 | 三个文件 |
| [仓库视图测试](repo-view.md#分享前) | Git读取、页面、导出 | 三个文件 |
| [备份恢复测试](backup.md#范围) | 备份、检查、恢复 | 两个文件 |
| [甘特网页测试](gantt-view.md#结果) | 日期规则与页面 | 三个文件 |
| [排期测试](schedule.md#测试) | 依赖、负责人、并行、顺序与CLI | `test/schedule.test.js`、`test/schedule-acceptance.test.js` |
| [ER网页测试](er-view.md#分享前) | SQLite结构读取与页面 | 三个文件 |
| [四种网页统一测试][h-041-html-suite] | 离线、转义、筛选、写入、可复现 | `test/html-suite-acceptance.test.js` |
| [队列测试](headless.md#queue运行中插入任务) | 插入、冲突、暂停、session范围、信号、恢复 | `test/headless-queue*.test.js test/task-conflict*.test.js test/queue-pause*.test.js test/pause-more*.test.js` |
| [运行控制测试](headless.md#暂停限制) | C1 `run`/`jobs --control-dir`；C2 cgroup v2严格校验、Gate Shim、冻融/终止/清理与真实委派环境显式跳过 | `test/run-control*.test.js`、`test/cgroup-freeze*.test.js` |
| [自动并行测试](headless.md#有余量时自动并行) | 余量判断、接口冷却、队列接入 | `test/capacity*.test.js test/headless-capacity*.test.js` |
| [Claude顾问测试](claude-advisor.md) | 伪CLI，不调用模型 | 两个文件 |
| [依赖保存测试](project-database.md#保存依赖) | 变更、查询、备份、损坏 | 两个文件 |
| [负责人测试](project-database.md#负责人) | 变更、查询、备份、损坏 | 两个文件 |
| [按计划任务派工测试](node-dispatch.md) | 类型登记、门禁、提示词、run/jobs、备份与追踪 | `test/node-dispatch.test.js`及独立验收测试 |
| [任务类型建议测试](node-dispatch.md#关键词建议只读) | 关键词、顺序、叶子范围、只读API与CLI | `test/kind-suggest.test.js`及独立验收测试 |
| [范围对比测试](scope-baseline.md) | 对比规则、只读、临时目录清理 | 两个文件 |
| [宿主组合测试][h-043-host-integration] | 队列、自动并行、顾问、压缩放在一起 | `test/host-integration-acceptance.test.js` |
| [预测测试](forecast.md) | 精确分布、样本日、状态 | `test/forecast*.test.js` |
| [需求追踪测试](trace.md) | 引用、历史、只读 | `test/trace*.test.js` |
| [宿主协议测试](host-protocol.md)、[UX协议测试](expert-use.md) | 纯函数契约、畸形输入 | `test/host-protocol*.test.js`、`test/expert-use*.test.js` |
| [预检CLI测试](preflight.md) | 15条路由、退出码、参数与文件错误、无回显 | `test/preflight-cli.test.js` |
| [nightly测试](nightly.md#出错时) | 打包、核对、工作流脚本（假`gh`） | 两个文件 |
| [安装测试](install.md#错误) | 安装、更新、回滚 | 两个文件 |
| [pi窗口设置测试](compaction-limit.md#启用pi) | 公式、RPC模型列表、筛选 | `test/pi-window.test.js` |
| └─&nbsp;设置与验收 | 设置合并与安全写入；模拟pi | `test/pi-window-acceptance.test.js` |
| [压缩上限测试](compaction-limit.md#限制) | pi、Antigravity CLI与Claude Code的次数、现场；真实pi | 七个文件 |

| 改了什么 | 至少运行 |
| --- | --- |
| 任何代码 | `npm test` + `test/evolved/` |
| `README.md`、`docs/project-database.md` | `test/evolved/`（会读取这两个文件） |
| `src/headless*.js`、`src/run-control.js`、`src/process-freeze.js` | 再加无头与自进化测试 |
| ├─&nbsp;`src/cgroup-freeze.js`、`src/evolve*.js` | 同上 |
| └─&nbsp;暂停/控制改动 | 另跑`test/cgroup-freeze*.test.js`、`test/run-control*.test.js` |
| └─&nbsp;暂停/控制改动续 | 另跑`test/queue-pause*.test.js`与`test/pause-more*.test.js` |
| `src/kind-store.js`、`src/node-dispatch.js` | 再加`node --test test/node-dispatch.test.js` |
| `src/kind-suggest.js`、`project-cli.js kind-suggest`、`ProjectStore.kindSuggestions` | 再加`node --test test/kind-suggest.test.js test/kind-suggest-acceptance.test.js` |
| `src/repo-*.js`、`src/html-cli.js` | 再加仓库视图测试；改页面时用浏览器看一次 |
| `src/html-*.js`、`src/project-store.js` | 再加HTML视图测试；改页面时用浏览器看一次 |
| `src/*backup*.js`、`src/project-store.js`、`src/store.js`、`src/workload.js` | 再加备份恢复测试 |
| `src/gantt-*.js`、`src/html-cli.js` | 再加甘特网页测试 |
| `src/er-*.js`、`src/html-cli.js` | 再加ER网页测试 |
| `src/advisor*.js`、`src/headless.js` | 再加Claude顾问测试 |
| `scripts/nightly.js`、`.github/workflows/nightly.yml` | 再加nightly测试，推送后先`dry_run` |
| `scripts/install.js`、`src/repo-snapshot.js` | 再加安装测试 |
| `hosts/pi/compaction-settings.js` | 再加`node --test test/pi-window.test.js test/pi-window-acceptance.test.js` |
| `src/compaction-policy.js`、`src/session-checkpoint.js`、其它`hosts/`、`.pi/` | 再加压缩上限测试 |

三个npm脚本逐一列出文件，不用目录发现或glob，也不随环境变量增减；旅程与候选测试只能显式运行。入口自测只解析脚本，不递归运行默认集合。

## 本机可移植性检查

`npm test`运行`test/test-portability.test.js`，在任务阶段拦住原本只在CI暴露的问题。

| 规则 | 检查 | 违规条件 |
| --- | --- | --- |
| P1 测试密闭 | 读取调用首参中的根目录字面量路径或`new URL` | 目标不是已跟踪文件或其父目录 |
| P2 Windows声明 | 守卫生成；引用`host-check-cli.js`时的宿主标记 | 用例没有跳过、待办或平台分支 |

| 豁免 | 写法 |
| --- | --- |
| 单行或上一行 | `// portability-allow: <非空理由>` |
| P2生成器注入 | 用例含`generate:`时，不计算宿主类标记 |

```sh
node scripts/test-portability.js
node scripts/test-portability.js --root /absolute/repository
node scripts/test-portability.js --help
```

CLI扫描git已跟踪的`test/**/*.js`，输出`{ ok, violations }` JSON。
退出码0表示通过，1表示存在违规，2表示参数或准备错误。

## 全量测试

```mermaid
flowchart LR
  A[发现套件] --> B[排除5个旅程]
  B --> C[CI参数运行套件]
  C --> D[ci-triage分类]
  D --> E[Git干净导出]
  E --> F[5个新根逐项运行]
  F --> G[每项ci-triage]
  G --> H[单行JSON汇总]
```

| 选项 | 作用 |
| --- | --- |
| `--phase all\|suite\|journeys` | 选择全部、普通套件或旅程 |
| `--tap FILE` | 仅`suite`；复制套件TAP供CI再次分类 |
| `--work DIR` | 使用已有的空白非符号链接目录；不自动删除 |
| `--keep` | 成功时保留自动创建的工作目录 |
| `--list` | 只输出文件计划，不创建目录 |
| `--help` | 输出JSON用法 |

| 汇总字段 | 内容 |
| --- | --- |
| 顶层 | `node`、`platform`、`work`、`ok`、`phases` |
| 阶段 | 名称、文件、测试退出码、分类退出码、TAP路径 |
| 分类 | `tests/pass/fail/skipped`及`new/known/flaky/stale`数量 |

| 退出码 | 含义 |
| ---: | --- |
| 0 | 所有阶段TAP完整，且无新失败 |
| 1 | 至少一个阶段不通过 |
| 2 | 参数或准备错误 |

默认工作目录位于系统真实临时目录。成功时删除；失败或使用`--keep`时保留证据。

## 在干净导出中测试

路径均为示例；`EXPORT`必须是新目录：

```sh
REF='<已审查的完整提交ID>'
EXPORT_PARENT='/absolute/path/to/test-exports'
EXPORT="$EXPORT_PARENT/pm-skill-clean"
mkdir -p "$EXPORT_PARENT"
mkdir "$EXPORT"
git archive --format=tar "$REF" README.md SKILL.md package.json .pi/extensions .pi/settings.json src hosts test config examples scripts docs \
  | tar -xf - -C "$EXPORT"
cd "$EXPORT"
npm test
```

隔离临时文件：

```sh
RUN_ROOT='/absolute/path/to/test-artifacts/run-001'
mkdir -p "$RUN_ROOT/tmp"
TMPDIR="$RUN_ROOT/tmp" TMP="$RUN_ROOT/tmp" TEMP="$RUN_ROOT/tmp" npm test
```

| 做 | 不做 |
| --- | --- |
| 叠加候选时只复制获准文件，记录来源与哈希 | 整目录复制脏工作区 |
| 只清理本次创建的临时夹具 | 删除原始证据、真实项目或无关路径 |

## 显式旅程配置

数据全部为`SYNTHETIC TEST ONLY`，但会创建目录和SQLite文件。

| 变量（规范化绝对路径） | 要求 |
| --- | --- |
| `PM_SKILL_BUNDLE` | 已存在的技能包，含`src/project-cli.js`；运行配置旅程须用当前提交的干净导出，见下 |
| `PM_JOURNEY_ROOT` | 父目录已存在，自身不存在；每次运行换新的 |

```sh
CLEAN_EXPORT='/absolute/path/to/test-exports/pm-skill-clean'
BUNDLE='/absolute/path/to/packages/pm-skill-t018/pm-skill'
JOURNEY_PARENT='/absolute/path/to/test-artifacts/journeys'
JOURNEY_ROOT="$JOURNEY_PARENT/node-22-run-001"
mkdir -p "$JOURNEY_PARENT"
cd "$CLEAN_EXPORT"
PM_SKILL_BUNDLE="$BUNDLE" \
PM_JOURNEY_ROOT="$JOURNEY_ROOT" \
npm run test:journey
```

| 会被拒绝（不是skip，也不改用cwd） |
| --- |
| 变量缺失；路径为相对或未规范化 |
| 技能包不存在或缺少CLI |
| 旅程根已存在 |
| 旅程根与技能包或测试cwd重叠、互相包含 |

补充套件不在任何npm入口内，各用一个全新的根：

| 套件 | 验证 | 不验证 |
| --- | --- | --- |
| `test/skill-journey-boundaries.test.js` | 上表的拒绝分支；保留子进程回执 | — |
| `test/runtime-onboarding-journey.test.js` | 运行配置与确认记录 | 模型调用、宿主设置、调度、压缩 |

```sh
PM_SKILL_BUNDLE="$BUNDLE" \
PM_JOURNEY_ROOT="$JOURNEY_PARENT/node-22-boundaries-001" \
  node --test --test-reporter=tap test/skill-journey-boundaries.test.js

# 运行配置旅程：技能包就是当前的干净导出
PM_SKILL_BUNDLE="$CLEAN_EXPORT" \
PM_JOURNEY_ROOT="$JOURNEY_PARENT/node-22-runtime-onboarding-001" \
  node --test --test-reporter=tap test/runtime-onboarding-journey.test.js

# 独立验收：旅程根的路径必须含空格和中文
PM_SKILL_BUNDLE="$CLEAN_EXPORT" \
PM_JOURNEY_ROOT="$JOURNEY_PARENT/合成 旅程-001" \
  node --test --test-reporter=tap test/runtime-onboarding-journey-acceptance.test.js
```

| 技能包 | 用于 | 原因 |
| --- | --- | --- |
| T018包（固定的历史输入，不重建） | `skill-journey*` | 项目CLI旅程 |
| 当前提交的干净导出 | `runtime-onboarding-journey*` | T018包只接受旧阈值0.5，测试按现行0.7 |

## 结果边界

| 测试通过说明 | 不说明 |
| --- | --- |
| 这些文件在该Node、系统、路径和配置下通过 | 宿主端到端调度/压缩可用 |
| | 整个产品、候选模块或发布流程已验收 |
| | 真实数据库、HTML导出、nightly已验证 |
| | 未列出的测试也运行过 |

| 记录 | |
| --- | --- |
| 环境 | Node/npm版本、cwd、环境变量边界 |
| 运行 | 命令、超时、退出状态 |
| 输出 | stdout、stderr；没有逐条保存的子命令不算独立回执 |

[h-041-html-suite]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/041-html-suite.md

[h-043-host-integration]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/tasks/043-host-integration.md
