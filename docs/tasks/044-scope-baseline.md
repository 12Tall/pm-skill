# T-044：计划范围与基线的对比（E3切片3）

来源：`IMPR-E3`，`U-ADD-MORE-TASKS-3`。只比较范围；不预测完成日期，不评价好坏，不做审批。

```mermaid
flowchart LR
  B["基线 = 一个备份文件"] --> C{"baseline-cli.js compare"}
  D[("当前计划库")] --> C --> O["新增 · 移除 · 取消 · 恢复 · 修改 · 点数变化"]
```

基线就是[备份](../backup.md)，由用户选定；不另存基线，不写任何计划库。

## 命令与API

`node src/baseline-cli.js compare --project ROOT --baseline FILE [--root ID]`，成功时标准输出一行JSON，退出码0；错误格式与退出码同`backup-cli.js`；支持`--help`。

`src/scope-baseline.js`：

| 导出 | 内容 |
| --- | --- |
| `compareScope(baseline, current, {rootId})` | 纯函数；两侧为`{projectId, revision, nodes:[{id,title,description,acceptance,category,parentId,state,points}]}`，`points`为有效的已确认点数或`null` |
| `compareBaseline(projectDir, file, {rootId})` | 读两侧后调用上一个 |

读取基线：先按`checkBackup`校验，再恢复到权限0700的私有临时目录读取，结束（含出错）后删除该目录。基线文件和当前库的字节不变。基线是不可信数据。

| 错误 | 情况 |
| --- | --- |
| `PROJECT_MISMATCH` | 两侧项目ID不同 |
| `BASELINE_NEWER` | 基线revision大于当前 |
| `NOT_FOUND` | `rootId`在两侧都不存在 |
| `INVALID_ARGUMENT` | 选项或纯函数输入不合法（缺字段、多字段、重复ID、未知状态、父级不存在、环） |
| 其它 | 沿用备份和计划库的错误码 |

## 输出

`{projectId, rootId, baseline:{revision,leaves,points,missingPoints}, current:{同前}, added, removed, cancelled, restored, changed, completed, pointsDelta}`

| 字段 | 内容 |
| --- | --- |
| 范围 | 没给`rootId`为全部；给了则每侧各自取该节点及后代，某侧没有该节点则该侧为空 |
| `leaves` | 该侧范围内未取消的叶子数 |
| `points` / `missingPoints` | 这些叶子的已知点数之和 / 缺点数的叶子数 |
| `added` / `removed` | 只在当前范围内 / 只在基线范围内的节点：`[{id,title,state,points,elsewhere}]`；`elsewhere`为真表示另一侧有此节点但不在范围内（移入或移出） |
| `cancelled` / `restored` | 两侧都有，由未取消变为取消 / 由取消变为未取消：`[{id,title}]` |
| `changed` | 两侧都有，且`title` `description` `acceptance` `category` `parentId` `points`有不同：`[{id,title,fields:[字段名]}]`，字段按前述顺序；不输出旧值与新值的长文 |
| `completed` | 两侧都有，由非`done`变为`done`：`[{id,title}]` |
| `pointsDelta` | 两侧`missingPoints`都为0时为`current.points − baseline.points`，否则`null`，不推算 |

列表按`id`码点排序；`title`取当前值，`removed`取基线值。只有状态变化（取消/恢复除外）不算范围修改。同一输入输出字节相同。

## 分工与验收

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/scope-baseline.js` `src/baseline-cli.js` `test/scope-baseline.test.js` |
| 独立测试 | `test/scope-baseline-acceptance.test.js` |

不改现有文件；可复用`ProjectStore.snapshot`、`workload`、`checkBackup`、`restoreProject`。若现有接口不够，停止并报告。验收：上述每行；临时目录在成功与失败后都不存在；两个输入文件字节与表不变。只用临时合成库。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| 备份里的计划树有环 | 沿用计划库的`TREE_CYCLE`；`INVALID_ARGUMENT`只用于纯函数的输入 |
| 已取消的祖先 | 不影响其未取消的后代计入`leaves` |
| 有效点数 | 已取消或有下级的节点为`null`，所以取消有点数的叶子也会在`changed`中列出`points` |
