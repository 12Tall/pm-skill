[← review角色卡](../roles/review.md)

# 交付核验与三分报告

```mermaid
flowchart LR
  P["preflight：检查声明边界"] --> V["delivery.verify：实际运行"]
  V --> R["delivery.report：三项独立报告"]
  R --> T["任务完成"]
  R --> A["验收通过"]
  R --> U["发布授权"]
```

## 与`preflight`的分工

| 工具 | 做 | 不做 |
| --- | --- | --- |
| `preflight` | 检查声明格式、边界与一致性 | 不读取候选产物，不实际运行检查 |
| `delivery.verify` | 计算摘要，实际运行检查，记录退出码与结果；pass只能经此记录 | 不发布，不把自报当作通过 |
| `delivery.report` | 检查当前产物与记录，分开报告三项 | 不执行检查命令，不从一项推导另一项 |

## `verify`

```sh
node src/delivery-cli.js verify \
  --project ROOT --constraint C-ID --artifact dist/result.txt \
  --platform linux-x64 --executor local-node \
  --expected-revision 12 --actor reviewer \
  -- node --test test/example.test.js
```

| 实际结果 | 记录结果 | 退出码 |
| --- | --- | --- |
| 退出0，产物摘要未变 | `pass` | `0` |
| 退出非0 | `fail` | 实际退出码 |
| 超时或无法启动 | `not-run` | `null` |
| 退出0，但检查期间产物变化 | `fail` | `0` |

| 安全边界 | 规则 |
| --- | --- |
| 约束 | 必须存在且为`confirmed` |
| 产物 | 相对项目根；根内普通文件；不得是符号链接 |
| 执行 | `shell:false`；工作目录为项目根；默认超时600秒 |
| 记录 | 方法、前摘要、退出码、平台、执行器、耗时与输出末尾 |
| 输出 | 命令输出先转义控制字符；stdout与stderr各保留末尾1000码点 |
| 生命周期 | 核验只追加；产物替换或约束在核验后被修改（含重新确认）时，旧结论变为`stale` |

## `report`

```sh
node src/delivery-cli.js report --project ROOT --root DELIVERY
node src/delivery-cli.js report --project ROOT --root DELIVERY --release-input U-RELEASE
```

| 部分 | 通过条件 | 不代表 |
| --- | --- | --- |
| `task` | 全部叶子有证据地`done`，或为`cancelled` | 验收通过 |
| `acceptance` | 适用约束全部通过，且无指定的开放审查 | 发布获授权 |
| `release` | 指定输入存在且`kind:"user"` | 工具会执行发布 |

### 验收阻断

| 状态 | 原因 | 复验 |
| --- | --- | --- |
| `fail` | 最新分组核验失败 | 按约束的`verification`处理后重跑`verify` |
| `stale` | 当前文件缺失、摘要与记录不同，或约束在核验后被修改 | 对当前产物与当前约束重跑`verify` |
| `not-run` | 检查超时或未启动 | 修复环境后重跑`verify` |
| `unverified` | 适用约束没有核验记录 | 运行`verify` |
| 开放审查 | 子树内`ask-user`或`fix-test`尚未解决 | 解决审查后重跑报告 |

适用约束包括子树节点、报告根的祖先节点及未绑定节点的全局约束。
子树外节点独有的约束不计入本次报告。

## 输出示例

```json
{
  "root": "DELIVERY",
  "revision": 13,
  "task": {
    "state": "complete",
    "leaves": { "total": 2, "done": 1, "cancelled": 1 },
    "pending": [],
    "doneWithoutEvidence": []
  },
  "acceptance": { "state": "passed", "blockers": [] },
  "release": {
    "authorized": false,
    "reason": "需用户单独授权；本工具不发布"
  }
}
```
