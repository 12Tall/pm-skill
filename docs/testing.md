# 测试入口

本项目要求 Node.js **>=22.13.0**，使用Node内置测试运行器和TAP报告。已交付核心没有外部运行时依赖；运行这些入口不需要也不应先执行`npm install`。

## 三个明确入口

| 命令 | 用途 | 固定选择 |
| --- | --- | --- |
| `npm test` | 默认回归 | 10个已验收核心/清单测试文件，加`test/test-entrypoints.test.js` |
| `npm run test:entrypoints` | 入口契约专项 | `test/test-entrypoints.test.js`与独立验收文件`test/test-entrypoints-acceptance.test.js` |
| `npm run test:journey` | 显式合成旅程 | 仅`test/skill-journey-acceptance.test.js` |

三个脚本都把文件逐一写入`node --test --test-reporter=tap`命令，不使用目录发现、glob或根据环境静默增减文件。默认入口不会发现旅程测试、独立入口候选或其他未验收测试；即使设置了旅程环境变量，也仍只运行固定默认集合。旅程与候选测试必须通过各自的显式入口运行。

入口自测以确定性解析脚本的方式核对固定argv、排除项和无shell/环境扩展，不递归启动仓库的真实默认集合。

## 在干净导出中测试

开发工作区可能同时包含未验收的tracked修改和untracked候选。不要在这种脏工作区运行`npm test`、`node --test`目录发现或通配命令。先从已经审查的提交导出一个新目录，再在该目录运行明确入口。下面的路径均为可替换示例，不指向真实项目或私有机器目录：

```sh
REF='<已审查的完整提交ID>'
EXPORT_PARENT='/absolute/path/to/test-exports'
EXPORT="$EXPORT_PARENT/pm-skill-clean"
mkdir -p "$EXPORT_PARENT"
mkdir "$EXPORT"
git archive --format=tar "$REF" package.json src test config examples scripts docs \
  | tar -xf - -C "$EXPORT"
cd "$EXPORT"
npm test
```

`EXPORT`必须是新目录。若要叠加待验候选，应只复制本次获准的文件并记录其来源与哈希；不要整目录复制脏工作区。

测试可以创建合成SQLite项目和其他临时夹具。为便于隔离和清理，给每次运行设置新的专用临时目录，并让`TMPDIR`、`TMP`、`TEMP`都指向它：

```sh
RUN_ROOT='/absolute/path/to/test-artifacts/run-001'
mkdir -p "$RUN_ROOT/tmp"
TMPDIR="$RUN_ROOT/tmp" TMP="$RUN_ROOT/tmp" TEMP="$RUN_ROOT/tmp" npm test
```

只清理该次测试自己创建的临时夹具，不删除原始证据、真实项目或无关路径。

## 显式旅程配置

旅程数据全部是`SYNTHETIC TEST ONLY`，但仍会创建项目目录和SQLite文件，因此必须显式提供：

- `PM_SKILL_BUNDLE`：规范化绝对路径，指向一个已存在的技能包目录；其中必须存在`src/project-cli.js`。
- `PM_JOURNEY_ROOT`：规范化绝对路径；父目录已经存在，但该根目录本身必须尚不存在。每次运行使用一个全新的根。

可替换示例：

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

配置缺失、相对或未规范化路径、bundle不存在/无所需CLI、journey根已存在，以及journey根与bundle或测试cwd直接重叠时都应拒绝，而不是skip、采用cwd或选择隐式项目。journey根也不能位于bundle内，bundle不能位于journey根内。被拒绝的位置不应被当作默认项目写入。

为避免覆盖，两次旅程运行不得复用同一个`PM_JOURNEY_ROOT`。原T018包是固定历史输入；本入口分离任务不会重建或更新该包。

补充边界回归文件不改变上述三个入口或`npm run test:journey`的固定含义。需要执行C1补充检查时，在含原旅程文件的干净副本中使用另一个全新根显式运行：

```sh
PM_SKILL_BUNDLE="$BUNDLE" \
PM_JOURNEY_ROOT="$JOURNEY_PARENT/node-22-boundaries-001" \
  node --test --test-reporter=tap test/skill-journey-boundaries.test.js
```

该文件会以合成路径动态探测原旅程的配置拒绝分支，并保留子进程回执；仍不得指向真实项目、复用旅程根或通过目录发现运行。

运行配置上手链路同样不加入默认入口。应在含候选文件的全新干净副本中，为每个Node版本使用新的独立根，单独执行：

```sh
PM_SKILL_BUNDLE="$BUNDLE" \
PM_JOURNEY_ROOT="$JOURNEY_PARENT/node-22-runtime-onboarding-001" \
  node --test --test-reporter=tap test/runtime-onboarding-journey.test.js
```

该文件只通过项目与运行配置公开CLI操作新建的合成项目；它验证配置与确认记录，不调用模型、不改变宿主设置，也不表示调度器或自动压缩策略已经实现。

## 结果边界

测试通过只说明所运行的明确文件在该Node、操作系统、路径和配置下通过。它不等于：

- pi、Claude Code或其他宿主的端到端调度/压缩能力已验收；
- 整个产品、所有候选模块或发布流程已接受；
- 真实项目数据库、真实HTML导出、Actions/nightly或远端发布已验证；
- 未列入入口的测试被隐式执行。

记录结果时应保留实际Node/npm版本、命令、cwd、环境边界、超时、退出状态及stdout/stderr；嵌套套件未逐条保存的子命令不能冒充独立回执。
