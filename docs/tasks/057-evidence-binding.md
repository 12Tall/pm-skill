# T-057：本地证据核验

来源：`E-EVIDENCE-CHECK`，`U-UX-ADVISOR-FEATURES`。把一个任务绑定到一次Git提交里的具体文件，以后查出变化。单次命令，不常驻，不自动改计划。

```mermaid
flowchart LR
  G[("Git提交：文件内容")] --> B["bind：算出绑定记录"] --> F["批次文件（未应用）"] -->|"你检查后 project-cli apply"| D[("计划库：观察输入")]
  D --> C{check：重新读Git} --> K[current 未变] & H[changed 需复核] & X[invalid 绑定不成立]
```

核验通过只说明文件和任务说明没有变；不说明测试通过、内容正确或任务完成。`check`不改任何东西，`bind`不改任务状态。

## 文件

| 文件 | 内容 |
| --- | --- |
| `src/evidence-binding.js` | `createBinding(projectDir, {nodeId, commit, paths})` `checkBindings(projectDir, {nodeId, ref})` |
| `src/evidence-cli.js` | `bind` `check` `--help` |
| `docs/evidence-binding.md` | 中文，表格和图优先，含完整流程、限制、测试命令 |

## 绑定记录

存为普通`observation`输入，正文是下列对象的规范JSON（键按码点排序、无空白）：

```text
{contract:'pm.evidence-binding', version:1, projectId, nodeId, nodeSha256,
 commit: 完整的小写提交ID, files: [{path, bytes, sha256}]}
```

| 字段 | 规则 |
| --- | --- |
| `nodeSha256` | 节点当前`{acceptance, description, title}`规范JSON的UTF-8 SHA-256；不含状态与证据 |
| `files` | 1–200个，按`path`码点排序，不重复；`bytes`与`sha256`取该提交中blob的原始字节，不取工作区 |
| `path` | 相对`--project`根目录，`/`分隔；非空，不含`.`或`..`段、空段、反斜杠、控制字符、开头的`/`；任一段不是`.git`或`.pm`（不分大小写） |
| 文件类型 | 普通或可执行blob；符号链接、子模块、目录拒绝 |
| 大小 | 单个 ≤ 64 MiB，合计 ≤ 256 MiB |

`--project`必须就是Git工作区的顶层目录。读取Git的方式（不启动shell、不运行钩子、过滤器、分页器或外部diff、不联网、不取缺失对象、清理`GIT_*`环境）与[T-031](031-html-repo-view.md)相同，可复用`src/repo-snapshot.js`已导出的函数，但不修改它。

## bind

```sh
node src/evidence-cli.js bind --project ROOT --node ID --file PATH [--file PATH]... [--commit REV] --input-id ID --out 新批次.json
```

| 项 | 规则 |
| --- | --- |
| `--commit` | 默认`HEAD`；解析成提交，记录完整ID |
| 批次 | `{expectedRevision, actor:"evidence-cli", reason:"bind evidence for <nodeId>", changes:[{op:"input.add", id:<--input-id>, kind:"observation", text:<绑定记录>, source:"evidence-cli bind"}]}`；`expectedRevision`为读取时的项目revision；只写文件，不应用 |
| `--input-id` | 合法且库中不存在，否则`INVALID_ARGUMENT` / `CONFLICT` |
| `--out` | 须不存在，独占创建，0600；已存在→`OUTPUT_EXISTS` |
| stdout | `{out, nodeId, commit, files:数量, inputId, expectedRevision}` |

`createBinding`返回`{revision, binding}`。

## check

```sh
node src/evidence-cli.js check --project ROOT [--node ID] [--ref REF]
```

→ `{projectId, revision, ref, refCommit, counts:{current,changed,invalid,unbound}, nodes}`。`ref`默认`"HEAD"`。

| 步骤 | 规则 |
| --- | --- |
| 找绑定 | `kind=observation`，`source`恰为`evidence-cli bind`，正文是合法的绑定记录，`projectId`与本库相同；每个节点取加入revision最大的一条，同一revision取批次中靠后的一条 |
| 形似但不合法 | `source`相同而正文不合规则：忽略，计入顶层`ignoredInputs`（ID按码点排序的数组） |
| 范围 | 给了`--node`：只该节点（不含后代），不存在→`NOT_FOUND`；未给：所有有绑定的节点，以及状态为`done`但没有绑定的**叶子** |

`nodes`按`id`码点排序：`[{id, state, status, inputId, commit, reasons}]`；`state`为任务状态；`unbound`的`inputId` `commit`为`null`，`reasons`为`[]`。

| `status` | 条件 | `reasons`（排序去重） |
| --- | --- | --- |
| `invalid` | 绑定在原提交上就不成立 | `COMMIT_MISSING`（提交不在本地）；`BOUND_FILE_MISMATCH:<path>`（原提交中不存在、类型不符、大小或哈希不同） |
| `changed` | 不是`invalid`，且有任一变化 | `COMMIT_NOT_IN_REF`（原提交不是`ref`的祖先或本身）；`FILE_CHANGED:<path>`；`FILE_MISSING:<path>`（`ref`中不存在或不是普通blob）；`NODE_CHANGED`（`nodeSha256`不同） |
| `current` | 以上都没有 | `[]` |
| `unbound` | 没有绑定 | `[]` |

`COMMIT_MISSING`时不再检查文件。未提交的改动不看。计划库的读取来自同一revision的一致快照；库字节、Git仓库与索引不变。

## 错误

退出码、stderr格式、`--help`同`trace-cli.js`。有`changed`或`invalid`时`check`仍退出0；结果看`counts`。

| 错误码 | 情形 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数、路径、数量、大小不合规；`REV`不能解析成提交；文件在该提交中不存在或类型不符 |
| `NOT_FOUND` | 节点不存在 |
| `CONFLICT` | `--input-id`已存在 |
| `OUTPUT_EXISTS` | `--out`已存在 |
| `NOT_A_REPOSITORY` | 不是Git工作区顶层，或没有Git |
| 其它 | 沿用计划库错误码，先用`ProjectStore`打开校验 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/evidence-binding.js` `src/evidence-cli.js` `test/evidence-binding.test.js` `docs/evidence-binding.md` |
| 独立测试 | `test/evidence-binding-acceptance.test.js` |

不改现有文件。测试只用临时合成仓库与合成库；覆盖每个错误码、每个`reasons`代码、中文与空格路径。Node 22.13.0与26.13.1都要通过。

## 复核后的补充

| 项 | 规则 |
| --- | --- |
| 一个路径读取失败 | 只影响该路径；同一提交的其它路径与其它节点的结果，与单独检查时相同 |
| `--out`写入失败后的清理 | 只在该路径仍是本次创建的文件（设备号与inode相同）时删除，否则保留；核对与删除之间极短的竞争不处理，写入说明的限制 |
