[← review角色卡](../roles/review.md)

# 平台定向核验

## 流程

```mermaid
flowchart LR
  R[platform.risk] --> P[platform.check-plan]
  P --> C{有同意?每次同意或常设同意}
  C -->|是| Q[platform.check-request --execute]
  C -->|否| S[停止外部操作]
  Q --> V[platform.check-result]
```

`plan`只读。`request --execute`会推送任务分支并触发Actions，须有用户同意。

| 同意方式 | 规则 |
| --- | --- |
| 每次同意 | 默认：每次执行前取得用户明确同意 |
| 常设同意 | 项目开启规则P6（`rules.crossPlatformCheck`），或项目有用户确认的事实`development.platformCheckAuto`；之后命中平台风险时自动执行，不逐次询问 |
| 始终禁止 | 推送默认分支、强推；默认分支只问origin（`origin/HEAD`→`git ls-remote --symref origin HEAD`），都不可用时拒绝推送 |
| 推送前 | 先输出一行`{"event":"push-target","origin","repo","branch","sha"}`，最后一行才是结果 |
| 绑定仓库 | 由origin地址解析`HOST/OWNER/REPO`，`gh`一律带`-R`（不受`GH_REPO`影响）；解析不了就拒绝 |
| 找运行 | 只认`gh workflow run`返回的本次运行链接（须同一仓库）；没有链接则`runId`为null，不从列表猜测 |
| 并发 | 定向档按目标系统分组且不取消进行中的运行；同一分支的多个系统可同时跑 |

## 判定

| 状态 | 含义 | 算通过 |
| --- | --- | --- |
| `passed` | 单个用例在该Node下至少一项通过，且无失败或跳过 | 是 |
| `failed` | 逐文件证据含失败 | 否 |
| `skipped-allowed` | 跳过原因匹配能力清单，且该平台明确不支持 | 是 |
| `pending-verification` | 跳过未获清单允许 | 否 |
| `not-executed` | 逐文件证据没有该用例 | 否 |
| `unverified-no-runner` | Android没有runner | 否 |

每个请求用例须在Node 22.13.0与26.13.1均为`passed`或`skipped-allowed`。

**未执行不等于通过。** 取消、未完成、SHA不符及缺少证据都不能标记已核验。

## 命令

```sh
node src/platform-check-cli.js plan --project ROOT --base REF
node src/platform-check-cli.js request --project ROOT --os windows \
  --tests "test/example.test.js" --branch task/example
node src/platform-check-cli.js request --project ROOT --os windows \
  --tests "test/example.test.js" --branch task/example --execute
node src/platform-check-cli.js result --project ROOT --run ID --sha SHA \
  --os windows --tests "test/example.test.js" [--capabilities FILE]
```

不加`--execute`只打印拟执行命令。执行时不使用强推，`gh`带`-R`绑定origin的仓库，并以gh返回的运行链接为准。

## 失败归因与关闭

```mermaid
flowchart LR
  F[失败] --> A[attribute归因]
  A --> D[按决定派修]
  D --> P[原失败平台复测]
  P --> R[另一受支持平台回归]
  R --> C[close关闭]
```

| 阶段 | 规则 |
| --- | --- |
| 归因 | `attribute`写入open审查；分类与决定沿用[产品约束](constraints.md#变更op)组合规则 |
| 派修 | 实现错误保留最小失败用例；测试错误修正平台假设并保留共有行为断言；环境缺失先补环境 |
| 原平台复测 | `fix-run`的SHA、平台须匹配；有失败运行（`--run-url`）的用例名时，失败用例须唯一且在修复运行通过 |
| 允许跳过的条件 | 只在有用例名证明时接受清单允许的跳过，且跳过不多于失败运行；没有用例名只接受严格`passed` |
| 另一平台回归 | 可给远端运行，或在不同本机平台、HEAD等于修复SHA且已跟踪文件无未提交改动时执行`node --test <test>` |
| 关闭 | 全部条件满足才写`review.update`为`resolved`；证据含两个SHA、原平台与回归平台、用例、链接、两个Node版本结果或本机退出码 |

| 禁止项 | 关闭结果 |
| --- | --- |
| 没有用例名证明时，在该测试文件新增或改动任何`skip`/`todo` | 拒绝，并报告文件与行号；有名单时由名单证明失败用例运行并通过 |
| 向已知失败基线新增或放宽条目、新增键，或改成无法解析 | 拒绝；默认检查`test/fixtures/ci-known-failures.json`；删除或缩小条目允许 |
| 新增`retry(`或`retries:`包装 | 拒绝，并报告文件与行号；JS文件中注释与字符串不算，文档文件不查 |
| 差异解析 | 固定`a/`、`b/`前缀并关闭颜色，不受用户git配置影响 |
| 原失败平台没有任何用例通过（全部跳过） | 拒绝；原失败用例必须实际运行通过 |

```sh
node src/platform-check-cli.js attribute --project ROOT --id R --node N \
  --test test/example.test.js --assertion "共有行为" \
  --classification implementation-defect --decision fix-implementation \
  --platform windows --failure-sha SHA --expected-revision N --actor NAME

node src/platform-check-cli.js close --project ROOT --id R --fix-sha SHA \
  --fix-run ID --regression-run ID --regression-os ubuntu \
  --expected-revision N --actor NAME
```

`--regression-local`使用当前Node可执行文件，且不启用shell。用例路径与`result`使用相同校验规则。

## CI目标（系统+架构）

不跑Node用例的项目（如Rust、交叉编译、模拟器）用目标档。目标由项目配置，工作流各自产出统一报告。

```mermaid
flowchart LR
  L[targets] --> Q[target-request --execute]
  Q --> W[target-result --wait 后台]
  W --> V{verified?}
  V -->|否| F[读log-failed并在该分支修复]
  F --> Q
  V -->|是| M[按平台分支规则合并]
```

配置`.github/pm-platform-targets.json`（随仓库提交）：

```json
{
  "version": 1,
  "targets": {
    "windows-x64": {
      "os": "windows",
      "arch": "x64",
      "workflow": "windows-target.yml",
      "artifact": "windows-x64-report",
      "report": "pm-platform-report.json",
      "inputs": {}
    }
  }
}
```

| 键 | 规则 |
| --- | --- |
| 目标名 | 小写字母数字与`-`，≤40码点；至多20个 |
| `--config` | 按真实路径核对须在项目内，符号链接指向项目外即拒绝 |
| `os` | `linux`、`windows`、`macos`、`none`（裸机） |
| `arch` | 小写字母数字与`_`，如`x64`、`aarch64` |
| `workflow` | 须支持`workflow_dispatch`；`inputs`逐项作为`-f key=value` |
| `artifact` | 各目标不重名；内含`report`文件 |

报告`pm-platform-report/v1`由工作流在测试后写出：

```json
{
  "format": "pm-platform-report/v1",
  "target": "windows-x64",
  "sha": "<GITHUB_SHA，40位>",
  "cases": [{ "name": "hello.exe", "status": "passed" }]
}
```

```sh
node src/platform-check-cli.js targets --project ROOT
node src/platform-check-cli.js target-request --project ROOT --targets windows-x64,linux-aarch64 \
  --branch platform/windows
node src/platform-check-cli.js target-request --project ROOT --targets all --branch platform/windows --execute
node src/platform-check-cli.js target-result --project ROOT --target windows-x64 --run ID --sha SHA --wait
```

| 状态 | 含义 | 算通过 |
| --- | --- | --- |
| `verified` | 运行成功，报告SHA与目标相符，全部用例`passed` | 是 |
| `failed` | 运行失败或有用例失败；附`carryOver`与`log`命令，有报告时附`failed` | 否 |
| `pending-verification` | 有用例`skipped` | 否 |
| `missing-report` / `invalid-report` | 运行成功但缺报告，或报告格式、目标、SHA不符 | 否 |
| `sha-mismatch` / `incomplete` / `cancelled` | 不是本次提交、未完成（含等待超时）、已取消 | 否 |

| 项 | 规则 |
| --- | --- |
| 推送与同意 | 同`request`：不推默认分支、不强推，先输出`push-target`；P6常设同意同样适用 |
| 分支名 | 只收短名；拒绝`refs/`、`heads/`等完整引用名与`HEAD`、`@`；推送用`refs/heads/B:refs/heads/B` |
| 多分支并行 | 每个分支各自`target-request`；各目标单独触发、互不取消，一个触发失败只记在该目标 |
| 等待 | `--wait`每`--interval`秒（默认30，至少5）查一次，最长`--timeout`秒（默认3600）；每次查询以剩余时间为限，宿主宜放后台 |
| 合并 | 全部所需目标`verified`后，按[平台分支](git/platform-branches.md)规则合并 |
| 本机 | Wine前缀、QEMU镜像等只在CI生成；不在项目目录内生成（递归监视会跟随其中指向`/`的链接） |

## 平台能力清单

```json
{
  "features": [
    {
      "id": "posix-mode",
      "description": "POSIX权限位",
      "platforms": {
        "linux": "supported",
        "windows": "unsupported",
        "macos": "supported"
      },
      "skipReason": "POSIX mode"
    }
  ]
}
```

`skipReason`是正则源。只有匹配功能且目标平台值为`unsupported`，跳过才可接受。

`testFile`与`testName`须成对提供非空精确字符串；存在时，文件、完整用例名、原因与平台须同时匹配。

## 边界

| 项 | 规则 |
| --- | --- |
| Android | 没有Actions runner，固定报告未验证 |
| 定向档 | 只核验受影响用例，不替代发布前`standard`矩阵 |
| 证据 | 必须核对运行的`headSha`与请求SHA |
| 外部命令 | `gh`缺失或未登录时明确报错，不伪报结果 |
