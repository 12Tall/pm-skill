# 失败场景检查模板

[返回`review`角色卡](../roles/review.md)

## 流程

```text
新任务 → template.list → 选用模板
已验证失败场景 → 用户同意 → template.add → 跨项目复用检查方法
```

模板不复制源码、数据库、授权或用户原话。`origin`只保存来源项目真实路径哈希的前16位。

## 命令

```sh
node src/check-templates-cli.js list
node src/check-templates-cli.js show --id stale-lock
node src/check-templates-cli.js add --file template.json
node src/check-templates-cli.js remove --id stale-lock
```

`add`与`remove`每次都须用户明确同意。

## 格式

```json
{
  "id": "stale-lock",
  "title": "拒绝过期锁",
  "scenario": "锁已超过有效期",
  "steps": ["创建过期锁", "运行检查"],
  "expected": "返回可恢复错误",
  "forbidden": "不得删除无关文件",
  "verification": "核对退出码与目标文件",
  "tags": ["filesystem"],
  "origin": "/absolute/source-project"
}
```

| 字段 | 规则 |
| --- | --- |
| `id` | 小写字母、数字、连字符；1–64字符 |
| 文本 | 每项≤2000码点 |
| `steps` | 不超过20项 |
| 存放 | 本机状态根的`check-templates/<id>.json` |
| 权限 | 私有目录；文件`0600` |
| 发布 | 临时文件写完后用`link`发布，不覆盖同名模板 |

## 拒绝内容

| 类型 | 示例 |
| --- | --- |
| 用户输入ID | `U-...`、`O-...` |
| 计划库 | `.pm/`、`project.sqlite` |
| 疑似密钥 | `ghp_`、`github_pat_`、`sk-`、`AKIA`、私钥头 |
| 大段源码 | 单个代码块超过40行 |

拒绝时返回`INVALID_ARGUMENT`并指出字段；重复ID返回`CONFLICT`。
