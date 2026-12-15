# 错误模式

错误模式用于记录重复出现的工程失败，并把反复错误升级为可确认的产品约束。

## 分类

| 分类 | 用途 | 常见来源 |
| --- | --- | --- |
| `test_ci_failure` | 测试或持续集成失败 | 本机测试、CI 任务、平台回归 |
| `review_bug` | 审查发现的实现缺陷 | 独立审查、返工复审 |
| `runtime_tool_error` | 运行时或工具调用失败 | CLI、沙箱、宿主工具 |

## 反复判定

| 次数 | `recurring` | 处理 |
| --- | --- | --- |
| 第 1 次 | `false` | 保存分类、签名、防范措施与关联链接 |
| 第 2 次及以后 | `true` | 标记为反复错误，并进入约束升级候选 |

同一分类下，签名去除首尾空白并忽略大小写后相同，即视为同一模式。

当记录结果满足 `recurring: true` 且 `constraintId: null` 时，CLI 额外返回：

```json
{ "suggestion": "propose-constraint" }
```

该字段只是下一步建议，不会自动创建约束或代替用户确认。

## 升级约束

```text
记录错误 ─► 第2次出现 ─► 提议约束 ─► 用户确认 ─► 验证与派工复用
```

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| 提议 | `proposed` | CLI 从反复错误生成约束，并关联来源输入与节点 |
| 确认 | `confirmed` | 用户确认后，约束成为实现、测试和审查的共同规则 |
| 验证 | 按约束记录 | 交付时保存验证结果与证据 |

提议动作不会代替用户确认。约束仍须通过项目约束流程确认后生效。

用 `project-cli.js info` 读取最新版本。按[产品约束流程](constraints.md)保存用户原话，再执行 `constraint.update`。

下例须替换版本号、实际用户原话及对应 ID，不能把示例本身当作确认：

```json
{
  "expectedRevision": 12,
  "actor": "user",
  "reason": "确认反复错误约束",
  "changes": [
    {
      "op": "input.add",
      "id": "U-CONFIRM-ERROR-PATH",
      "kind": "user",
      "text": "确认采用这条路径约束。",
      "source": "用户原话"
    },
    {
      "op": "label.set",
      "inputId": "U-CONFIRM-ERROR-PATH",
      "label": "other",
      "by": "agent"
    },
    {
      "op": "constraint.update",
      "id": "ERRC-ERR-001",
      "patch": {
        "status": "confirmed",
        "confirmedInputId": "U-CONFIRM-ERROR-PATH"
      }
    }
  ]
}
```

## 派工注入

派工与审查只注入同时满足以下条件的反复错误：

| 条件 | 说明 |
| --- | --- |
| 已关联约束 | 未提议约束的模式不注入 |
| 约束已确认 | `proposed`、`retired` 等状态不注入 |
| 节点范围适用 | 约束关联当前节点或其任一祖先节点 |

已确认约束会同时进入“产品约束”区，供实现、测试、审查和返工任务复用。
普通待确认约束仍列在待确认区；关联错误模式的提案隐藏标题，避免默认标题泄漏签名。

`--node` 可重复传入。不指定节点时，提案不会用于任何任务；可通过 `constraint.update` 补充 `nodeIds`。

### 提示预算与脱敏

| 项 | 契约 |
| --- | --- |
| 单项摘要 | 签名与防范措施各最多 200 个 Unicode 字符 |
| 错误模式区 | 最多 4000 UTF-8 字节，空间不足时省略余项 |
| 完整提示 | 最多 100000 UTF-8 字节 |
| 换行 | 转为 ` ↵ `，不能形成伪造标题或规则 |
| 控制字符 | 替换为空格，提示中不保留空字符 |

记录前仍应删除密钥、令牌、个人信息和不必要日志。截断与转义不是敏感信息清理的替代品。

## CLI

### 记录

错误模式由操作者在失败复现、CI 或审查后手动录入；系统不从日志自动采集。

```sh
node src/error-pattern-cli.js record \
  --project /path/to/project \
  --category test_ci_failure \
  --signature "Windows 路径失败" \
  --prevention "统一使用 path.join" \
  --link ci:RUN-123 \
  --link review:REV-7
```

`--link` 可重复，格式为 `kind:target`，`kind` 支持 `ci`、`review`、`commit`、`node`。

每次执行 `record` 都会计数，即使链接已存在。第二次记录时，输出 `count: 2` 和 `recurring: true`。

### 列表与详情

```sh
node src/error-pattern-cli.js list \
  --project /path/to/project \
  --category test_ci_failure \
  --recurring true

node src/error-pattern-cli.js show \
  --project /path/to/project \
  --id ERR-001
```

`record` 和 `propose-constraint` 每次成功写入都推进一次项目版本并留下历史记录。失败时事务回滚。

写入时用 `--expected-revision N` 指定刚读取的项目版本；省略时 CLI 即时读取。遇 `STALE_REVISION` 先核对已有记录，不要直接重试。

`list` 与 `show` 各使用一个只读事务，不创建数据库或扩展表。
项目未建档时返回 `NOT_INITIALIZED`；尚无错误模式扩展时，`list` 返回空数组。
`show` 找不到记录时返回 `NOT_FOUND`。

### 提议约束

```sh
node src/error-pattern-cli.js propose-constraint \
  --project /path/to/project \
  --id ERR-001 \
  --rule "路径必须由平台无关 API 生成" \
  --scope "文件路径处理" \
  --forbidden "禁止拼接平台专属分隔符" \
  --verification "运行可移植性测试" \
  --source-input U-SOURCE \
  --node T-IMPLEMENT
```

只有 `recurring: true` 且尚未关联约束的模式可以提议。输出状态为 `proposed`。

## 输出与错误

| 情况 | 输出位置 | 退出码 |
| --- | --- | --- |
| 成功 | 标准输出中的 JSON | `0` |
| 参数或业务错误 | 标准错误中的 `{ "error": { "code", "message" } }` | 非零 |
