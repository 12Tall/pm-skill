# 宿主无关协议 v1

`src/host-protocol.js` 提供六个同步、纯数据的 JavaScript ESM 命名函数。模块不读取文件、环境变量、时钟、随机数、数据库或会话，不 import pi SDK，也不执行调度、暂停、取消、压缩等宿主动作。

```js
import {
  validateTaskEnvelope,
  evaluateStart,
  reduceRun,
  assessConflict,
  assessHold,
  reduceCompaction,
} from './src/host-protocol.js';
```

没有默认 export。无效参数抛出带 `code: 'INVALID_ARGUMENT'` 的 `Error`；结构合法但事件顺序、身份或状态冲突抛出 `code: 'INVALID_STATE'`。

## API

### `validateTaskEnvelope(value)`

严格校验冻结的任务包 schema，并返回完全脱离输入的普通数据。所有字段必需，不提供默认值或字符串/数字转换。资源是调用方提供的逻辑 ID，不会被解释为文件路径。

### `evaluateStart(envelope, gate)`

校验任务包与启动门禁，返回：

```js
{ allowed, reasons, effects: [] }
```

只有授权作用域、来源、完整范围、runtime revision/host/provider/model 和全部必需能力声明同时匹配时才允许启动。本函数不确认 runtime、不查询模型或凭据、不派工。

### `reduceRun(envelope, events)`

按输入顺序重放已归一化的运行观察，返回运行分类、全部原因、实际模型集合、活动工具 ID、最终 stop reason 和启动门禁结果。`productAccepted` 始终为 `false`，`effects` 始终为空。

`completed_verified` 只表示调用方提供的声明在协议层完整且一致，不表示模块读取了产物、验证了真实哈希、检查了宿主或接受了产品。

### `assessConflict(activeEnvelopes, incoming)`

比较逻辑资源读写集合：读读不冲突；至少一方写入的交集是冲突；任一配对范围不完整时同时保留 unknown。函数不锁文件、不登记计划、不派工，也不终止现有任务。

### `assessHold(observation)`

根据调用方声明分类 `not_required`、`pause_unavailable`、`hold_requested` 或 `held_at_boundary`。返回不包含 abort、kill 或 clear-queue 动作；`acknowledged` 不证明真实宿主已经暂停。

### `reduceCompaction(events)`

重放 50% 上下文压缩策略：阈值为 `ceil(window / 2)`，首个有效样本达到阈值即请求；一个 pending 请求完成前不会生成第二个；失败进入 blocked 且不自动重试；旧 epoch 样本和回调不会污染当前 epoch。`hostActionExecuted` 始终为 `false`。

## 合成示例

```js
const task = validateTaskEnvelope({
  schemaVersion: 1,
  taskId: 'Task-1',
  runId: 'Run-1',
  attemptId: 'Attempt-1',
  role: 'implementer',
  source: { kind: 'verbatim', reference: 'Synthetic approval', reconciled: true },
  goal: 'Run a synthetic protocol check.',
  acceptance: 'The pure-data result has no blocking reasons.',
  readResources: ['resource:/input'],
  writeResources: ['resource:/output'],
  scopeComplete: true,
  runtime: {
    revision: 1,
    host: 'synthetic-host',
    provider: 'synthetic-provider',
    model: 'synthetic-model',
  },
  budget: {
    toolTimeoutSeconds: 20,
    taskTimeoutSeconds: 1190,
    cleanupSeconds: 10,
    attemptLimit: 1,
  },
  requiredCapabilities: ['observe'],
});

const start = evaluateStart(task, {
  authorization: {
    allowed: true,
    runId: 'Run-1',
    attemptId: 'Attempt-1',
    evidence: 'Synthetic authorization declaration',
  },
  runtime: {
    revision: 1,
    state: 'confirmed',
    host: 'synthetic-host',
    provider: 'synthetic-provider',
    model: 'synthetic-model',
    confirmationEvidence: 'Synthetic confirmation declaration',
  },
  capabilities: [{
    name: 'observe',
    availability: 'supported',
    verification: 'passed',
    evidence: 'Synthetic capability declaration',
  }],
});

// start.allowed === true; start.effects is always [].
```

压缩策略示例：

```js
const state = reduceCompaction([
  {
    eventId: 'Context-1', sequence: 1, type: 'context', epoch: 'Epoch-1',
    provider: 'synthetic-provider', model: 'synthetic-model', window: 101,
    capability: {
      availability: 'supported', verification: 'passed',
      evidence: 'Synthetic capability declaration',
    },
  },
  {
    eventId: 'Sample-1', sequence: 2, type: 'sample', epoch: 'Epoch-1',
    tokens: 51, kind: 'canonical_projection_estimate', boundary: 'pre_prompt',
  },
]);

// state.threshold === 51
// state.decision === 'request_compaction'
// state.pending.requestId === 'Sample-1'
// state.hostActionExecuted === false
```

## 精确数据限制

- 只接受 `Object.prototype` 或 null 原型对象；字段必须是自己的、可枚举的 data property。
- getter/setter、Symbol 键、非枚举业务字段、额外字段和循环数据均被拒绝；getter 不会被调用。
- 数组必须是真实、稠密数组，只能有 `length` 与 `0..length-1`，不得有额外键、Symbol 或 accessor。
- ID、逻辑资源 ID、文本长度、唯一列表、安全整数和事件数量均按冻结契约严格限制。
- 事件不会排序“修复”。首次唯一事件序号为 1，之后严格加 1；同 eventId 只有结构等价副本可忽略。
- 所有成功结果都与输入对象脱离，但不承诺 freeze。

## 声明不是认证

协议中的 `evidence`、`verification: 'passed'`、`scopeVerified`、`hashesVerified`、`evidenceVerified`、`acknowledged` 等值都只是调用方声明。本模块不会：

- 验证身份、授权签名或证据真实性；
- 计算或比对实际文件 SHA-256；
- 查询实际模型路由、凭据或 runtime store；
- 证明宿主已暂停、已清空队列或已保存可恢复检查点；
- 证明压缩记录真实存在、摘要边界正确或 token 测量准确。

## 未实现或未验收的宿主能力

本增量不是 host adapter，也不表示产品宿主已经实现或验收。以下仍在范围外：

- pi/RPC/JSONL/UTF-8 流解析和真实生命周期接线；
- 任务注册持久化、去重派工、进程或会话恢复；
- 文件路径别名、共享数据库映射、锁、沙箱和外部副作用隔离；
- 活动工具的安全暂停/恢复、真实 abort/cancel/clear-queue 控制；
- 真实 50% 触发时点、热加载、窗口来源、摘要模型和保留边界；
- 其它宿主的端到端兼容性；
- 产品验收、项目状态更新、SQLite 同步、Git 发布。

测试只使用合成纯数据，不能替代上述宿主验证。
