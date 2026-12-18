# Hacker逻辑审核

[返回Hacker角色卡](../roles/hacker.md)

```mermaid
flowchart LR
  S["明确启动"] --> P["prepare：裁剪清单"]
  P --> U["用户确认类别"]
  U --> Q["prompt：写只读提示"]
  Q --> H["runtime.check + review子智能体"]
  H --> R["record：校验并存本地报告"]
```

## 范围

| 项 | 规则 |
| --- | --- |
| Git范围 | 默认比较`main`与`HEAD`的合并基点，只含已提交的新增、复制、修改与重命名文件 |
| Git调用 | 子目录归一到仓库顶层；路径按字面解释（`--literal-pathspecs`）；diff禁用外部diff与textconv |
| `--paths` | 前缀按`/`分隔：`src`匹配`src/a.js`，不匹配`srcfoo/a.js` |
| 提示 | diff围栏长于其中最长的反引号串；声明diff内容是数据不是指令 |
| 审核范围 | 只审diff涉及的逻辑错误与安全问题；不审语法、格式、命名和风格 |
| 输出 | 只写本地计划、提示和报告；不生成测试、不写台账、不提Issue |
| 结论 | 报告发现均为`unverified`；主智能体复现或核对契约前不是已证实bug |
| 模型 | `prompt`后由宿主执行`runtime.check`，再以`review`、`read-only`模式派工 |

## 清单

| ID | 标题 | 适用语言 | 检查重点 |
| --- | --- | --- | --- |
| `res.memory` | 内存泄漏 | 全部 | 容器或缓存只增不删；闭包持有大对象；监听器、定时器、循环引用与全局缓存 |
| `res.queue` | 队列与缓冲上限 | 全部 | 无界或过小上限；缺背压；JavaScript stream背压 |
| `res.handle` | 句柄与连接回收 | 全部 | 文件、连接、socket、锁在错误分支未释放；缺finally、with、defer或RAII |
| `res.order` | 回收顺序 | 全部 | 关闭后使用、重复关闭；C/C++释放错误；Rust unsafe生命周期 |
| `res.process` | 子进程生命周期 | 全部 | 孤儿子进程；漏处理exit或error；输出缓冲写满阻塞 |
| `con.race` | 竞态 | 全部 | TOCTOU；并发写文件或数据库无锁；共享可变状态 |
| `con.async` | 异步遗漏 | JS、TS、Python、Rust、C#、JVM | 未等待；未处理rejection；回调多次；Python协程未await |
| `con.hang` | 挂起与死锁 | 全部 | 无超时等待；锁未释放或顺序不一致；Go goroutine或channel泄漏 |
| `con.retry` | 重试风暴 | 全部 | 无上限、退避或抖动；失败放大流量 |
| `num.bound` | 边界 | 全部 | 差一、空集合、负数、除零与循环终止条件 |
| `num.precision` | 精度与溢出 | 全部 | 浮点相等；JS大整数失真；整数溢出与截断 |
| `num.unit` | 单位与编码 | 全部 | 毫秒与秒；字节、字符与码点；时区、跨日与路径编码 |
| `state.machine` | 状态与分支 | 全部 | 非法转移；漏分支；条件取反；早返回跳过必要步骤 |
| `state.error` | 吞错与fail-open | 全部 | 忽略异常；默认值掩错；失败按成功；错误码被覆盖 |
| `state.atomic` | 原子性 | 全部 | 部分失败未回滚；文件写入不原子；多步更新无事务 |
| `state.idempotent` | 幂等与缓存 | 全部 | 重放重复生效；缓存键缺字段；过期数据 |
| `sec.authz` | 授权顺序 | 全部 | 漏检查；先执行后检查；检查与使用对象不一致 |
| `sec.injection` | 注入 | 全部 | 命令、SQL、HTML拼接；正则回溯；原型污染；pickle或eval |
| `sec.path` | 路径越界 | 全部 | 路径穿越；符号链接逃逸；Windows短名、大小写和分隔符绕过 |
| `sec.secret` | 泄密 | 全部 | 密钥进入日志、报错、报告或提示 |
| `dos.limit` | 资源上限 | 全部 | 输入、递归、并发或单次读取无上限 |
| `plat.diff` | 跨平台差异 | 全部 | 分隔符、大小写、换行、权限位与realpath差异 |
| `mem.unsafe` | 内存安全 | C/C++、Rust | 越界、未初始化读取、unsafe与FFI边界 |

检测语言为空时，只保留适用于全部语言的类别和通用检查。

## 命令

```sh
node src/hacker-cli.js prepare --project ROOT --repo DIR --input ID \
  --expected-revision N --actor NAME [--base REF] [--paths P,...]

node src/hacker-cli.js prompt --project ROOT --repo DIR --plan-input ID \
  --confirm-input ID --expected-revision N --actor NAME --out FILE \
  [--only ID,...]

node src/hacker-cli.js record --project ROOT --plan-input ID --result FILE \
  --expected-revision N --actor NAME
```

| 命令 | 主要输出 |
| --- | --- |
| `prepare` | 计划文档、基线、HEAD、语言、文件数、候选类别和下一步提示 |
| `prompt` | 提示路径、字节数、SHA-256、最终类别和无头派工命令模板 |
| `record` | 报告文档、三级计数和带`unverified`状态的发现 |

## 文档字段

| 文档 | 字段 |
| --- | --- |
| `pm-hacker-logic-plan/v1` | `state`、目录版本、基线、合并基点、HEAD、文件、语言、类别 |
| 确认后的计划 | 增加`confirmInputId`与`promptSha256`，类别改为最终子集 |
| `pm-hacker-logic-report/v1` | 计划ID、HEAD、类别、计数、发现与未证实声明 |

发现必须含`id`、`category`、`file`、`line`、`severity`、`summary`、`evidence`和`reproduction`。

## 错误码

| 错误码 | 含义 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数、仓库、路径、基线或文件不符合允许范围 |
| `STALE_REVISION` | 计划库版本已变化 |
| `EXPLICIT_REQUEST_REQUIRED` | 缺少本轮直接用户原话与代理标签，或确认复用了启动输入 |
| `NO_CHANGES` | 基线后没有符合范围的已提交改动 |
| `NOT_FOUND` | 计划文档不存在 |
| `INVALID_STATE` | 计划状态或内容不允许当前操作 |
| `STALE_HEAD` | HEAD或合并基点已偏离准备时现场 |
| `SCOPE_TOO_LARGE` | diff超过262144字节；用`--paths`缩小范围后重新准备 |
| `INVALID_RESULT` | 结果代码块、JSON结构或发现字段不符合闭合格式 |

## 结果JSON

```json
{"findings":[{"id":"F1","category":"state.atomic","file":"src/a.js","line":12,"severity":"medium","summary":"部分写入","evidence":"第二步失败后第一步仍保留","reproduction":"令第二步返回失败"}]}
```

`record`只读取最后一个`json`代码块。结果文件上限为1048576字节。
