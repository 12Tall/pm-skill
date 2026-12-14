[← review角色卡](../roles/review.md)

# 平台风险分类与定向选测

## 入口

```sh
node src/platform-risk-cli.js --project ROOT --base REF \
  [--platforms linux,windows,macos[,android]] [--config FILE]
```

此能力只读Git改动与项目文件，不触发工作流，也不写计划库。

## 为什么必须明确基线

| 情况 | 没有基线 | 明确`--base REF` |
| --- | --- | --- |
| 干净工作树 | 可能误判为零改动 | 纳入`REF...HEAD`的已提交改动 |
| 未提交改动 | 只能看到当前工作区 | 与已提交改动合并分析 |
| 复核 | 比较范围不明确 | 可重复核对同一比较范围 |

改动范围包含`REF...HEAD`、已跟踪工作区改动和未跟踪文件。

## 风险映射

| 风险 | 典型匹配 | 目标平台 |
| --- | --- | --- |
| `path` | 路径分隔、规范化、相对路径、临时目录、大小写比较 | Windows、macOS |
| `permissions` | `chmod`、权限位、`X_OK`、`access` | Windows |
| `file-replace` | 重命名、链接、复制、删除及占用错误 | Windows |
| `sqlite-cleanup` | `DatabaseSync`、关闭、`-wal`、`-shm` | Windows |
| `process` | 启动、终止、信号、分离进程、隐藏窗口 | Windows |
| `host-integration` | `hosts/`、`hooks`、`settings.json` | Windows |
| `line-endings` | CRLF、`os.EOL`、`autocrlf` | Windows |
| `orchestration` | 配置声明的编排路径 | 全部声明平台 |

扫描只检查改动行与改动路径。每行结果记录文件、行号、风险、平台、用例和匹配理由。

`.md`、`.txt`、`.html`等说明文字不做改动行关键词扫描，只按路径规则判断。

## 输出

| 字段 | 含义 |
| --- | --- |
| `base` | 调用者明确给出的比较基线 |
| `local` | 当前Node运行平台映射后的名称 |
| `platforms` | 项目声明支持的平台 |
| `docOnly` | 改动是否全部为Markdown |
| `rows` | “改动 → 风险 → 平台 → 用例 → 选择理由”明细 |
| `byPlatform` | 各平台汇总后的用例、本机标记与状态 |

纯文档改动的`rows`为空，`byPlatform`只保留本机及文档契约选测结果。

## 平台状态

| 状态 | 含义 |
| --- | --- |
| `local` | 当前平台在本机运行所列用例 |
| `needs-remote` | 本机缺少该桌面平台；交给T-130经同意后使用Actions |
| `unverified-no-runner` | Android没有runner；未验证，不算通过 |

## 可选配置

```json
{
  "testPattern": "^test/.+\\.test\\.js$",
  "orchestration": ["配置路径前缀或精确路径"],
  "journeys": ["test/example-journey.test.js"],
  "alwaysRun": ["test/contract.test.js"]
}
```

未知键、非法平台、无效基线和缺少`--base`均按参数错误退出。
