# T-071：建议任务类型

来源：`U-BUILD-FOUR`；计划项`H-KIND-SUGGEST`。`U-NODE-DISPATCH-OK`的约定不变：代码不替用户登记类型，没登记就不能派工。

```mermaid
flowchart LR
  N[没有类型的叶子] --> S["kind-suggest：关键词对照"] --> U{用户看建议}
  U -->|同意或改正| K["kind.set + 真实用户输入"]
  U -->|不同意| X[不登记]
```

## 1. 命令

```sh
node src/project-cli.js kind-suggest --project ROOT [--root ID]
```

| 项 | 规则 |
| --- | --- |
| 范围 | `planned`或`in_progress`、自己没有登记类型的叶子；按计划树顺序；`--root`不存在→`NOT_FOUND` |
| 输出 | `{"projectId","revision","rootId","items":[{"nodeId","title","state","suggestion","candidates","matches"}]}` |
| `suggestion` | 唯一命中的类型，否则`null` |
| `candidates` | 命中的类型，按`TASK_KINDS`顺序 |
| `matches` | `[{"kind","keyword","field"}]`，按`TASK_KINDS`顺序、再按关键词表顺序；`field`为`title`或`category` |
| API | `store.kindSuggestions({rootId})`；`src/kind-suggest.js`导出纯函数`suggestKind({title, category})`→`{suggestion,candidates,matches}`与冻结的`KIND_KEYWORDS` |
| 写入 | 不写计划库、不建表、不生成可直接执行的`kind.set`、不调用模型；`run --node`、`jobs`、`node-prompt`行为不变，仍报`NODE_KIND_MISSING` |

## 2. 关键词

只看标题；标题没有命中任何类型时才看`category`。不看说明与验收条件（常提到测试、审查，会误判）。

| 类型 | 关键词（按此顺序） |
| --- | --- |
| `understand` | 调研 了解 分析 research investigate analyze |
| `design` | 设计 design |
| `plan` | 规划 拆分 plan |
| `write` | 实现 开发 编写 修复 重构 implement write fix refactor feature bug |
| `test` | 测试 test |
| `review` | 审查 复核 review |
| `conclude` | 总结 结论 summarize conclude |
| `confirm` | 验收 确认 confirm accept |

| 匹配 | 规则 |
| --- | --- |
| 中文 | 子串 |
| 英文 | 不分大小写的整词：前后不是ASCII字母、数字或下划线；不匹配词形变化 |
| 多个类型命中 | `suggestion:null`，列出全部候选，不排先后 |

## 3. 文档

| 文件 | 内容 |
| --- | --- |
| `docs/node-dispatch.md` | 命令、关键词表、“建议不是登记”、误判的例子 |
| `docs/task-models.md` `docs/project-database.md` `docs/testing.md` | 只改有关之处；没有则不改 |
| `README.md` `SKILL.md` | 加入口；“按计划自动判断类型 未实现”改为：只给建议，仍须用户确认并用`kind.set`登记 |
| 帮助 | `project-cli.js --help` |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/kind-suggest.js` `src/project-store.js` `src/project-cli.js` `test/kind-suggest.test.js` 上节文档；已有测试中与本契约直接冲突的期望值只改冲突处 |
| 独立测试 | `test/kind-suggest-acceptance.test.js`：各表各行，只用公开API与CLI，合成临时项目 |
