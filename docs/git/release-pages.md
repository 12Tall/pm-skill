# GitHub Release网页

## 流程图

```text
已提交的 progress/plan.html 与 progress/gantt.html
                         │
                         ▼
发布 Release / 手动触发 / workflow_call
                         │
                         ▼
检出 Release 标签 → 校验网页标记 → 上传两个资产
```

## 用法

| 操作 | 命令 | 结果 |
| --- | --- | --- |
| 预览 | `node src/git-cli.js release-pages --repo ROOT` | 返回状态与工作流内容，不写文件 |
| 自定目录 | `node src/git-cli.js release-pages --repo ROOT --html-dir docs/status` | 预览指定网页目录 |
| 写入 | `node src/git-cli.js release-pages --repo ROOT --write` | 仅在目标不存在时创建工作流 |

写入目标为`.github/workflows/pm-release-pages.yml`。已有不同内容时不会覆盖。

## 结果字段

| 字段 | 含义 |
| --- | --- |
| `repo` | 目标Git工作树根目录的绝对路径 |
| `path` | 工作流文件的绝对路径 |
| `htmlDir` | 标签提交内的网页目录 |
| `status` | 写入前状态：`absent`、`current`或`different` |
| `written` | 本次是否创建文件 |
| `bytes` | 生成内容的UTF-8字节数 |
| `sha256` | 生成内容的SHA-256 |
| `content` | 仅预览返回的完整YAML |

## 触发方式

| 方式 | 行为 |
| --- | --- |
| Release发布 | `release: published`自动处理该Release标签 |
| 复用工作流 | 发布工作流通过`workflow_call`传入已有Release标签 |
| 手动触发 | `workflow_dispatch`要求输入已有Release标签 |

由`GITHUB_TOKEN`创建的Release不会触发其它工作流。

发布工作流应直接调用本工作流：调用任务`needs`发布任务，并给`contents: write`；`release`换成你的发布任务名：

```yaml
jobs:
  attach-release-pages:
    needs: release
    permissions:
      contents: write
    uses: ./.github/workflows/pm-release-pages.yml
    with:
      tag: ${{ needs.release.outputs.tag }}
```

手动运行时，在Actions页面选择工作流并填写已存在的Release标签。

## 发布前

| 步骤 | 命令 | 要求 |
| --- | --- | --- |
| 生成 | `node src/progress-cli.js write --project ROOT --html-dir progress` | 生成计划页和甘特页 |
| 提交 | `git add progress/plan.html progress/gantt.html` | 两个网页必须进入待发布标签提交 |
| 核对 | `node src/progress-cli.js check --project ROOT --html-dir progress` | 退出码必须为0 |

## 上传内容

| 文件 | 内容规则 |
| --- | --- |
| `plan.html` | 计划页不含详情 |
| `gantt.html` | 甘特排期页 |
| 两个文件 | 只使用`progress-cli`生成并已提交的网页 |

## 限制

| 限制 | 说明 |
| --- | --- |
| 平台 | 仅支持GitHub Release |
| 同名资产 | 已有`plan.html`或`gantt.html`时失败，不覆盖 |
| 数据库 | 工作流不读取、上传或打包计划库 |
| 来源 | 只读取Release标签提交中的网页 |

## 测试命令

```bash
node --test test/release-pages.test.js test/git-cli-acceptance.test.js test/git-cap-stdin.test.js test/capabilities-acceptance.test.js test/roles-cli.test.js test/docs-prose.test.js test/doc-links.test.js
npm test
```
