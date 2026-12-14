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

## 边界

| 项 | 规则 |
| --- | --- |
| Android | 没有Actions runner，固定报告未验证 |
| 定向档 | 只核验受影响用例，不替代发布前`standard`矩阵 |
| 证据 | 必须核对运行的`headSha`与请求SHA |
| 外部命令 | `gh`缺失或未登录时明确报错，不伪报结果 |
