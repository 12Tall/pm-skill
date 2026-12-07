# T-040：在计划库里保存任务依赖（E3切片1）

来源：`IMPR-E3`，`U-ADD-MORE-TASKS-2`。E3其余切片（负责人/资源、需求变更、范围基线/预测）另行冻结，本任务不做。

```mermaid
flowchart LR
  B["apply：dependency.add / remove"] --> D[("计划库：依赖边")]
  D --> O["dependencies：顺序、可开始、在等谁"]
  D --> I["impact：改了它影响谁"]
  F["--file 图文件"] -.->|"仍可用，行为不变"| O & I
```

边的方向：`prerequisiteId → dependentId`（先决 → 下游）。只保存用户或观察来源明确给出的依赖；不从父子关系、ID、文字推断；不自动改状态、不派工、不排期。

## 变更

| op | 字段（封闭，全部必填） |
| --- | --- |
| `dependency.add` | `prerequisiteId` `dependentId` `inputId` |
| `dependency.remove` | `prerequisiteId` `dependentId` `inputId` `reason`（非空，≤ 4000，规范化同`workload.revoke`） |

| 规则 | 错误 |
| --- | --- |
| 两个节点与`inputId`须存在（同一批中先前新增的算存在） | `NOT_FOUND` |
| 边已存在 | `CONFLICT` |
| 删除不存在的边 | `NOT_FOUND` |
| 自环，或整批完成后有环 | `DEPENDENCY_CYCLE` |
| 整批完成后一端是另一端的祖先（含之后移动节点造成的） | `INVALID_STATE` |
| 整批完成后超过5000条边，或涉及超过1000个节点 | `INVALID_STATE` |

环与祖先只看整批的最终状态，所以同批先加后删可以成立。任何错误整批回滚，包括首次建表。历史照常记录`changes_json`。

## 存储：`src/dependency-store.js`

与`src/workload.js`相同的可选扩展方式，基础schema版本不变，没有用到依赖的库不新增任何表。

| 表 | 列（依次） |
| --- | --- |
| `pm_project_dependency_schema` | `id`（=1） `version`（=1） |
| `pm_project_dependency_edges` | `prerequisite_id` `dependent_id` `input_id` `added_revision`；主键为前两列；外键到节点与输入 |

读写前校验扩展：未知版本→`UNSUPPORTED_SCHEMA_VERSION`；缺表、多表、列不符、行非法、悬空引用、环、祖先边→`INVALID_STATE`。`backup` `check` `restore`同样校验；依赖随备份保存和恢复，不合格→沿用工作量扩展的错误码。

## 查询

| 命令 | 用`--stored`读取已保存的依赖 |
| --- | --- |
| `dependencies --project ROOT --stored` | `{revision, edges, topologicalOrder, ready, waiting}` |
| `impact --project ROOT --stored --changed ID[,ID...]` | `{revision, changedNodes, impactedNodes}`；ID须在项目中，否则`NOT_FOUND`；没有依赖边的ID允许 |

| 字段 | 内容 |
| --- | --- |
| `edges` | `[{prerequisiteId, dependentId, inputId}]`，按两个ID依次词法排序 |
| `topologicalOrder` | 有边的节点，形状与排序规则同带`--file`时 |
| `ready` | 有边、状态`planned`、所有直接先决都是`done`的节点；形状同上，按拓扑顺序 |
| `waiting` | 有边、状态`planned`、有直接先决不是`done`的节点：`[{node, waitingFor:[节点…]}]`；`cancelled`的先决仍算未满足 |

`--stored`是无值开关，与`--file`必须恰好给一个；两者都给或都不给→`INVALID_ARGUMENT`（现有测试已规定不带`--file`报错）。没有保存过依赖：数组全为空，不建表。一次查询是一致的读取快照。带`--file`时的参数、输出、错误逐字节不变。其它命令输出不变。

`ProjectStore`新增`dependencies()`与`dependencyImpact(changedNodeIds)`，返回同上。

## 分工与验收

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/dependency-store.js` `src/project-store.js` `src/project-validation.js` `src/project-cli.js` `src/project-backup.js` `test/dependency-store.test.js` |
| 独立测试 | `test/dependency-store-acceptance.test.js` |

`src/dependency-graph.js` `src/dependency-impact.js`不改，可复用。验收：上述每行规则与错误；旧库（无扩展、有工作量扩展）打开与写入后表不变；并发写`STALE_REVISION`；备份往返；损坏的扩展；`npm test`、`test/evolved/*`、`test/backup*`、`test/html-*`全部通过；Node 22.13.0与当前版本。只用临时合成库。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| `--help` | `commands.dependencies`与`commands.impact`及其示例逐字不变（现有测试规定）；另加键`dependencies --stored`与`impact --stored`，值为各自的参数 |
| 历史 | `changes_json`保存规范化后的变更，`node.add`等会补默认字段；测试只比较依赖变更本身 |
