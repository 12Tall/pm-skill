# 交接声明预检 API

命令行入口：[预检CLI](preflight.md)`handoff`类别（只读一份JSON，不读声明的真实文件）。

`src/handoff-declaration.js`提供三个同步纯数据函数：

| API | 实际行为 |
| --- | --- |
| `createHandoffDraft(binding)` | 校验闭合的`Binding`，返回深度脱离的保守草稿；不复制预期身份，不生成哈希、命令数或通过结论 |
| `validateHandoffDeclaration(value)` | 校验完整v1结构，返回深度脱离的普通对象/数组；不执行关系判断 |
| `assessHandoffDeclaration(value)` | 先执行同样的结构校验，再收集全部适用的一致性诊断，并保留完整的T013清单评估 |

## 边界

| 会做 | 不会做 |
| --- | --- |
| 检查调用方给出的声明结构和声明间关系 | 读取文件、枚举目录、计算真实哈希或核验文件内容 |
| 返回`consistent_by_declaration`或`blocked` | 认证身份、模型、独立性、生命周期或授权 |
| 调用`./evidence-inventory.js`校验/评估非空`inventory` | 派工、调用模型、访问网络/SQLite/宿主SDK或执行产品动作 |
| 保留所有适用理由并确定性排序 | 批准产品、Git操作、READY投递或发布 |

模块只从`./evidence-inventory.js`导入`validateEvidenceInventory`和`assessEvidenceInventory`，没有其它导入或外部副作用。

## 输入外壳

```js
{
  binding: {
    taskId, runId, attempt, role, provider, model,
    controls: {manifestPath, readyPath},
    codePaths, requiredPaths, preserved,
    executionPolicy, minimumCurrentProductCommands
  },
  ready: {
    contract: 'pm.handoff-declaration',
    version: 1,
    identity,
    completed,
    ready,
    independentReviewCompleted,
    evidenceComplete,
    productAccepted: false,
    verdict,
    blockers,
    codeFiles,
    artifacts,
    findings,
    execution,
    failureEvidence
  },
  inventory: null // 或完整的pm.evidence-inventory v1声明
}
```

| 结构 | 规则 |
| --- | --- |
| `Binding` | 所有字段必需；`codePaths`为1..32个唯一逻辑路径；`requiredPaths`/`preserved`各最多128项 |
| `Ready` | 所有字段必需；`productAccepted`只能是`false`；不存在别名、默认值、裁剪或类型转换 |
| `codeFiles` | 0..32个“逻辑路径 → 小写SHA-256”自有数据属性，不是分组对象 |
| `artifacts` | 八个必需槽：`designed`、`audit`、`findings`、`review`、`commands`、`check`、`unchangedProof`、`manifest`；每槽为`File`或`null` |
| `findings` | `null`或闭合对象：`open`、`resolved`、`processDeviations`、`blockers` |
| `execution` | `null`或`{current,inherited}`；当前收据和结果即使产品命令数为0也必需 |
| `inventory` | `null`或完整T013声明；非空值仍受T013自身更窄的深度8、20000节点等规则约束 |

完整字段、关系和诊断定义见[T015设计契约][h-015-handoff-declaration]。

## 数据与错误规则

| 项 | 限制 |
| --- | --- |
| 对象/数组 | 仅普通或`null`原型；数组必须稠密；业务属性必须是自有、可枚举数据属性 |
| 拒绝项 | getter/setter、symbol键、隐藏属性、额外数组属性、其它原型、循环及不支持的标量 |
| 单次API预算 | 根深度最大16；最多40000个值节点；字符串值合计最多1000000个UTF-16单元；对象最多100键；数组最多1000项 |
| 数字 | 非负安全整数且拒绝`-0`；`attempt`从1开始；命令计数为0..1000，继承命令计数为1..1000 |
| 路径 | 1..300个UTF-16单元；相对逻辑路径；禁止首尾空白、控制字符、反斜线、冒号、空/`.`/`..`分段和未配对代理项 |
| 非法输入 | 抛出`Error`，且`error.code === 'INVALID_ARGUMENT'`；错误消息不是稳定接口 |
| 输出 | 普通、可修改、深度脱离的数据；不修改输入，不保留输入共享别名，也不与此前返回值共享对象 |

合法的动态路径键（包括自有`__proto__`）会作为普通数据保留，不会改变输出原型；闭合对象中的未知`__proto__`仍会被拒绝。

## 评估结果

关系理由按`code`、`field`、`value`的原始JavaScript UTF-16顺序排序，`null`排在字符串前；相同三元组只保留一次。`checked`只统计声明值，不是测试成绩：

```js
{
  status: 'consistent_by_declaration' | 'blocked',
  reasons: [{code, field, value}],
  inventoryAssessment: null, // 或完整T013评估
  checked: {
    codeFiles,
    requiredPaths,
    currentProductCommands,
    inheritedProductCommands
  },
  filesRead: false,
  contentVerified: false,
  identityAuthenticated: false,
  lifecycleVerified: false,
  independenceVerified: false,
  hostActionExecuted: false,
  productAccepted: false,
  effects: []
}
```

| 执行策略 | 一致条件 |
| --- | --- |
| `current_only` | 没有继承执行项 |
| `inherited_only` | 当前产品命令数为0，且至少有一个继承执行项 |
| `mixed` | 当前产品命令数大于0，且至少有一个继承执行项 |

`consistent_by_declaration`只表示给定声明在规则下相互一致。相互一致的伪造声明也可能通过；文件存在性、真实内容、身份、独立审查、运行结束状态和产品接受都必须由外层另行核验。

## 可运行的最小例子

在仓库根目录执行：

```sh
node --input-type=module <<'EOF'
import {
  assessHandoffDeclaration,
  createHandoffDraft,
  validateHandoffDeclaration,
} from './src/handoff-declaration.js';

const draft = createHandoffDraft({
  taskId: 'T052',
  runId: 'run-1',
  attempt: 1,
  role: 'implementer',
  provider: 'local',
  model: 'deterministic',
  controls: {
    manifestPath: 'evidence/manifest.json',
    readyPath: 'evidence/ready.json',
  },
  codePaths: ['src/handoff-declaration.js'],
  requiredPaths: [],
  preserved: [],
  executionPolicy: 'current_only',
  minimumCurrentProductCommands: 0,
});

console.log(validateHandoffDeclaration(draft).ready.verdict);
console.log(assessHandoffDeclaration(draft).status);
EOF
```

输出：

```text
pending
blocked
```

草稿被阻塞是预期行为：它不会把模板冒充为已完成、已有证据或已获批准的交接。

[h-015-handoff-declaration]: https://github.com/12Tall/pm-skill/blob/7c0ab9d/docs/designs/015-handoff-declaration.md
