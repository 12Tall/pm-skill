# 本地证据核验

把任务说明与一次 Git 提交中的文件原始字节绑定；之后只读比较指定提交。它不核验内容正确性、测试结果或任务完成状态。

```mermaid
flowchart LR
  N[任务标题/说明/验收] --> B[bind]
  G[(Git 提交中的 blob)] --> B
  B --> J[0600 批次 JSON]
  J -->|人工检查后 project-cli apply| D[(计划库 observation)]
  D --> C[check]
  G2[(ref 提交)] --> C
  C --> R[current / changed / invalid / unbound]
```

## 命令

| 操作 | 命令 | 写入 |
| --- | --- | --- |
| 生成绑定批次 | `node src/evidence-cli.js bind --project ROOT --node ID --file PATH [--file PATH]...` | 只独占创建 `--out` |
| └─&nbsp;其余参数 | `[--commit REV] --input-id ID --out BATCH.json` | 不应用批次、不改任务状态 |
| 核验 | `node src/evidence-cli.js check --project ROOT [--node ID] [--ref REF]` | 无 |
| 帮助 | `node src/evidence-cli.js --help` | 无 |

`--commit`与`--ref`默认 `HEAD`。`--project`必须同时是计划项目根目录和 Git 工作区顶层目录。

### 完整流程

```sh
node src/evidence-cli.js bind \
  --project /path/to/project \
  --node BUILD \
  --file 'src/main.js' \
  --file 'docs/说明.md' \
  --input-id O-BUILD-EVIDENCE-1 \
  --out /tmp/build-evidence.json

# 检查生成的批次后再显式应用
node src/project-cli.js apply \
  --project /path/to/project \
  --file /tmp/build-evidence.json

node src/evidence-cli.js check --project /path/to/project
```

## API

```js
import {
  createBinding,
  checkBindings,
} from "./src/evidence-binding.js";

const created = createBinding(projectDir, {
  nodeId: "BUILD",
  commit: "HEAD", // 可省略
  paths: ["src/main.js"],
});

const checked = checkBindings(projectDir, {
  nodeId: "BUILD", // 可省略；给出时不含后代
  ref: "HEAD",     // 可省略
});
```

| 函数 | 返回 |
| --- | --- |
| `createBinding` | `{revision, binding}` |
| `checkBindings` | `{projectId, revision, ref, refCommit, counts, nodes, ignoredInputs}` |

## 绑定内容

绑定以 `kind:"observation"`、`source:"evidence-cli bind"` 保存。正文是无空白、键按 Unicode 码点排序的规范 JSON：

```text
{contract:"pm.evidence-binding", version:1, projectId, nodeId, nodeSha256,
 commit, files:[{path,bytes,sha256}]}
```

| 字段 | 含义 |
| --- | --- |
| `nodeSha256` | 当前 `{acceptance,description,title}` 规范 JSON 的 UTF-8 SHA-256；状态和证据字段不参与 |
| `commit` | `REV` 解析后的完整小写提交 ID |
| `files` | 提交中普通/可执行 blob 的原始字节数与 SHA-256；按路径码点排序 |

路径必须相对项目根目录、使用 `/`，且不得包含空段、`.`、`..`、反斜杠、控制字符、绝对路径或大小写不敏感的 `.git`/`.pm` 段。

## `check` 结果

未指定 `--node` 时，范围为：所有有有效绑定的节点，以及所有已完成但无绑定的叶子节点。节点按 ID 码点排序。

| `status` | 条件 | `reasons` |
| --- | --- | --- |
| `current` | 原绑定成立，且任务说明、ref 文件和提交关系均未变 | `[]` |
| `changed` | 原绑定成立，但当前比较有变化 | `COMMIT_NOT_IN_REF`、`FILE_CHANGED:<path>`、`FILE_MISSING:<path>`、`NODE_CHANGED` |
| `invalid` | 绑定在原提交上就不成立 | `COMMIT_MISSING`、`BOUND_FILE_MISMATCH:<path>` |
| `unbound` | 范围内节点没有有效绑定 | `[]` |

| `check`细节 | 规则 |
| --- | --- |
| `reasons` | 排序并去重 |
| `changed`或`invalid` | 命令仍退出`0`；调用方读取`counts`和节点状态 |
| 来源相同但正文、项目ID或记录形状无效 | 输入不会成为绑定 |
| 上述输入ID | 出现在排序后的`ignoredInputs` |

## 读取与限制

| 项 | 规则 |
| --- | --- |
| 文件数 | 每条绑定 1–200 |
| 单文件 | ≤ 64 MiB |
| 合计 | ≤ 256 MiB |
| 文件类型 | 仅普通或可执行 blob；拒绝符号链接、子模块和目录 |
| 工作区 | 不读取未提交内容；绑定和核验都读取提交对象 |
| Git | 参数数组、`shell:false`、清理继承的 `GIT_*`、禁用可选锁与懒取对象；不运行钩子、过滤器、分页器或外部 diff，不联网 |
| 计划库 | `check`在同一只读 revision 快照中读取；不改库、仓库或索引 |
| 路径读取失败 | 只影响该路径；同一提交中的其它路径和其它节点仍独立核验 |
| 输出失败清理 | `bind`仅在`--out`仍指向本次创建的设备号与 inode 时删除失败输出；身份核对与删除之间的极短竞争不处理 |
| 自动化边界 | 不常驻、不调用模型、不自动应用批次、不改变任务状态 |

| 同一节点有多条有效绑定 | 采用规则 |
| --- | --- |
| revision不同 | 采用加入 revision 最大的一条 |
| revision相同 | 采用批次中位置靠后的一条 |
| `COMMIT_MISSING` | 不再检查该绑定的文件 |

## 错误

stderr 为单行 `{"error":{"code","message"}}`，失败退出 `1`。

| 代码 | 情形 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数、路径、数量、大小、提交/ref 或文件类型不合规 |
| `NOT_FOUND` | 节点不存在 |
| `CONFLICT` | `--input-id`已存在 |
| `OUTPUT_EXISTS` | `--out`已存在 |
| `NOT_A_REPOSITORY` | 项目不是 Git 工作区顶层或 Git 不可用 |
| 计划库错误码 | 由 `ProjectStore`原样返回 |

## 测试

```sh
node --test --test-reporter=tap test/evidence-binding.test.js
npm test
```

测试仅创建临时合成项目、Git 仓库和计划库，不使用网络或真实项目数据；交付验收应分别在 Node.js 22.13.0 与 26.13.1 运行。
