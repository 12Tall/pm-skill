# 调查后澄清

[返回`pm`角色卡](../roles/pm.md)

## 流程

```text
保存原话 → 只读调查 → 分类 → clarify.check → 只问待决定项
```

| 分类 | 要求 |
| --- | --- |
| 已核实事实 | 每条须有非空`evidence`；可写文件路径、命令或输入ID |
| 推测 | 每条须写非空`basis` |
| 待你决定 | 问题须非空；选项如有则为2–4项；建议须属于选项 |

仓库能回答的问题先调查，不转问用户。无证据的事实改列为推测。

## 命令

```sh
node src/clarify-cli.js check --file clarification.json
node src/clarify-cli.js check --file - < clarification.json
```

输入：

```json
{
  "facts": [{"text": "测试使用Node内置运行器", "evidence": ["docs/testing.md"]}],
  "guesses": [{"text": "改动可能只影响CLI", "basis": "现有入口边界"}],
  "decisions": [{"question": "采用哪个档位？", "options": ["light", "standard"], "recommended": "light"}]
}
```

| 结果 | 行为 |
| --- | --- |
| 通过 | stdout输出`{ok:true, markdown}`；Markdown含三张独立表格 |
| 不通过 | stderr输出错误JSON，退出1 |
| 单元格 | 换行转为` ↵ `；竖线转义；超过120码点截断并加`…` |
