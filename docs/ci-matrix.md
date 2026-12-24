# CI 分级矩阵

手动运行用`workflow_dispatch`；正式发布未复用已有验证时，通过`workflow_call`调用`standard`。

## Tier

| tier | 系统与 Node | 阻断规则 |
| --- | --- | --- |
| `quick` | Ubuntu 24.04 × 26.13.1 | 新失败或 TAP 不完整会阻断 |
| `standard` | Ubuntu、Windows × 22.13.0、26.13.1 | 所有矩阵项都阻断 |
| `full` | `standard`的4项 + macOS × 22.13.0、26.13.1（advisory，不阻断） | Ubuntu、Windows阻断；macOS仅供参考 |
| `ubuntu` | Ubuntu 24.04 × 22.13.0、26.13.1；平台分支专用 | 两项都阻断 |
| `windows` | Windows latest × 22.13.0、26.13.1；平台分支专用 | 两项都阻断 |
| `macos` | macOS latest × 22.13.0、26.13.1；平台分支专用 | 两项都阻断 |
| `targeted` | 由`targeted_os`选一个桌面系统，两个Node版本只跑`targeted_tests` | 两项都阻断；未执行不算通过 |

## 作业流程

```txt
workflow_dispatch(tier, targeted_os, targeted_tests) 或 workflow_call(tier)
  └─ plan：生成 include 矩阵并校验定向用例
       └─ test：准备环境
            ├─ 常规档：test-full suite → tests.tap + test-full-suite.json
            ├─ targeted：Node测试器 → tests.tap + files.json
            ├─ ci-triage → triage.md + triage.json
            ├─ test-full journeys → 干净导出 + 5个TAP + 汇总（定向档仅在选中旅程时运行）
            ├─ Step Summary
            └─ artifact
```

普通套件与旅程都由`scripts/test-full.js`编排。CI保留独立分类步骤，供Step Summary展示。

每个测试作业限时 30 分钟。普通套件的 Node 超时为 300 秒，并启用强制退出。

pi 真机用例通过 Node 26.13.1 直接启动包入口，避免 Windows 的命令包装器和旧版 Node 的兼容问题。项目测试进程仍使用矩阵指定的 Node 版本。

| 并发 | 规则 |
| --- | --- |
| 手动运行（非定向） | 同分支新运行取消旧运行 |
| 定向档 | 按`targeted_os`分组，不取消进行中的运行 |
| 发布复用 | 不取消也不被取消 |

## 基线规则

| 分类 | 含义 | 退出影响 |
| --- | --- | --- |
| `new` | 本平台和 Node 主版本未命中基线 | 退出码 1 |
| `known` | 命中已知失败 | 无 |
| `flaky` | 命中偶发失败 | 无 |
| `stale` | 适用的 known 条目本次未失败 | 无 |
| incomplete | TAP 缺少 `# tests` | 退出码 2 |

基线文件是 `test/fixtures/ci-known-failures.json`。匹配键是 `file + name`，并检查平台与 Node 主版本。

基线只降不升。删除已恢复的 known 条目前，应先核对各适用矩阵项。

新增 flaky 条目必须填写具体原因。不得用 flaky 隐藏稳定复现的新失败。

## 本地分类

```sh
node scripts/ci-triage.js \
  --tap tests.tap \
  --platform linux \
  --node 26.13.1 \
  --baseline test/fixtures/ci-known-failures.json \
  --markdown triage.md \
  --json triage.json
```

| 退出码 | 含义 |
| ---: | --- |
| 0 | 没有新失败，且 TAP 完整 |
| 1 | 至少一个新失败 |
| 2 | TAP 不完整 |
| 64 | 参数错误 |
