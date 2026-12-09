# T-076：一次登记全部唯一的类型建议

来源：`U-FINISH-REST-4`；计划项`H-KIND-APPLY`。在[T-071](071-kind-suggest.md)上增加；`kind-suggest`本身仍只读，规则不变。

```mermaid
flowchart LR
  S["kind-suggest：看建议"] --> U[用户同意，保存为真实输入] --> A["kind-apply --input"] --> K["唯一建议：登记"]
  A --> X["多个或零个候选：跳过并列出"]
```

## 1. 命令

```sh
node src/project-cli.js kind-apply --project ROOT --input ID --expected-revision N --actor NAME [--root ID]
```

| 项 | 规则 |
| --- | --- |
| 范围与判断 | 与`kind-suggest`相同的叶子、顺序与`suggestion`；不看模型，不猜测 |
| `--input` | 必须是已有的`kind=user`输入，与`kind.set`相同的检查与错误码；命令不能代替用户同意 |
| `--expected-revision` | 正整数，必填；与当前版本不同→`STALE_REVISION`，不写 |
| `--actor` | 必填，同`apply`批次的`actor`规则；`reason`固定为`apply unique kind suggestions` |
| 登记 | 全部唯一建议在同一事务、同一版本内按`kind.set`写入并进入历史；读取建议与写入之间不得插入其它修改；任一失败全部回滚 |
| 超过批次操作上限 | 与`apply`相同的错误，不部分写入；提示可用`--root`分批 |
| 已登记类型的节点 | 不覆盖 |
| 没有唯一建议 | 不写、不增加版本、不建扩展表，`applied`为空 |
| 输出 | `{"projectId","revision","rootId","applied":[{"nodeId","kind"}],"skipped":[{"nodeId","candidates"}]}`；`revision`为写入后的版本；按计划树顺序 |
| API | `store.applyKindSuggestions({rootId, inputId, expectedRevision, actor})`，返回同上 |

登记不派工，不改变节点状态。

## 2. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/node-dispatch.md` | 命令；先看建议再同意；关键词会误判（例如“不要测试”），登记后用`kind.set`改正 |
| `docs/project-database.md` `README.md` `SKILL.md` `project-cli.js --help` | 只改有关之处；README“还不能做什么”的对应行改为：不理解语义，多个或零个候选仍须用户指定 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/project-store.js` `src/project-cli.js` `test/kind-apply.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/kind-apply-acceptance.test.js`：各表各行，只用公开API与CLI，合成临时项目；含并发修改与回滚 |
