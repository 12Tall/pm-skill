# T-001：跨宿主首次配置确认（Plan）

## 目标及边界

实现 R-012、R-013、R-014 的第一个可验证增量，并为 R-008/R-010 提供可配置基础。用户 U-001 已授权本次开发使用 sol 实现与测试；最终技能用户仍须首次确认自己的候选配置。

只实现配置提案、确认、撤销、版本保护与 SQLite 审计，不实现调度进程或计划树。项目数据库拓扑 Q-002 待确认，不做默认工作目录数据库、不做全局注册表。

## 接口契约（供实现与独立测试共用）

- Node.js ESM，`node:sqlite`，无外部运行时依赖。最低声明版本 22.13，本机 26.13；最低版本未实际测试时要如实说明。
- `package.json`：private=true；type=module；`npm test` 等于 `node --test`。
- `config/runtime.example.json` 保存可编辑候选（不是已确认配置）；模型默认只是本次环境快照，不能写死在核心业务逻辑。
- 候选对象仅允许下列键；拒绝未知键（避免不小心持久化 token / apiKey 等秘密），嵌套同样严格：

```json
{
  "schemaVersion": 1,
  "host": "pi",
  "dispatchMode": "host",
  "scheduler": { "provider": "openai-codex", "model": "gpt-6-astra" },
  "implementer": { "provider": "openai-codex", "model": "gpt-5.6-sol" },
  "tester": { "provider": "openai-codex", "model": "gpt-5.6-sol" },
  "compaction": { "threshold": 0.5, "capability": "unknown" }
}
```

- `host`：1..80 长度的非空标识字符串，允许自定义宿主，不用枚举锁死。`dispatchMode` 仅 `host` / `manual` / `external-cli`（只记录方式，不执行命令）。
- 三个模型对象的 provider / model 必须都是非空、去除首尾空白的字符串（每个最长 200）；如果宿主不能提供信息，请询问用户，不用虚构的模型标识或暗中回退。
- `compaction.threshold` 必须恰为 0.5；`capability` 仅 `unknown` / `supported` / `unsupported`。这是声明/候选，绝不能据此宣称正在自动压缩；无宿主验证时保留 unknown。
- 拒绝不合法类型、缺键、空白值；错误带稳定的 `code`，不要回显秘密或整个输入。

### JavaScript API

`src/runtime-config.js`：

- `validateConfig(config)`：校验并返回与输入无共享引用的普通 JSON 对象；失败 throw，code=`INVALID_CONFIG`。

`src/store.js`：

- `new RuntimeStore(dbPath)`：显式路径；测试可用 `:memory:`；自动创建不存在的父目录；自己的表名使用 `pm_runtime_` 前缀。SQLite foreign_keys=ON、busy_timeout、事务；仅管理自己的 schema version，不改动其他应用表，不降级高版本。
- `propose(config)` → `get()` 的结果；新提案 revision 从 1 递增，状态 pending，清除旧确认，即使相同配置再次提案也重新确认。
- `get()` → null 或 `{revision, state, config, confirmedBy, confirmationEvidence}`；state=`pending` / `confirmed` / `revoked`；pending/revoked 时后两项 null。
- `confirm({revision, actor, evidence})`：revision 为正安全整数，actor/evidence 非空字符串。只有当前 pending 且 revision 匹配才可确认，state 变为 confirmed；返回 get()。
- `revoke({reason})`：reason 非空；已有 profile 时变 revoked，清空确认，返回 get()；撤销后需新提案再确认，不能原地 reconfirm。
- `assertConfirmed({host, revision})`：只在 state=confirmed、host 和 revision 精确匹配时返回 get()；只证明已记录确认，不证明模型可用、调度受支持或压缩已生效。
- `history()` → 按 id 升序的 `{id, action, revision, actor, evidence}` 数组；action=`propose` / `confirm` / `revoke`；propose actor/evidence=null，revoke actor=null、evidence=reason。
- `close()`：释放连接。
- 不匹配 code=`STALE_REVISION`；未找到配置 code=`NOT_FOUND`；状态不允许 code=`INVALID_STATE`；未确认时 guard code=`NOT_CONFIRMED`；host 不匹配 code=`HOST_MISMATCH`；无效方法参数 code=`INVALID_ARGUMENT`。校验必须在改变数据前发生，失败不新增审计；修改和对应审计必须在同一事务。不同连接并发不得丢 revision。
- 防止已有更高 schema version 被悄悄重置；重复打开不重置数据或审计。数据库不持久化环境变量、鉴权信息、完整聊天或私有推理。

### CLI

`node src/cli.js <command> --db PATH [...options]`，每个成功输出一行 JSON，失败输出 stderr JSON `{error:{code,message}}` 并 exit 非零（参数错误不得伪成功）；严格解析参数，拒绝未知命令、未知/缺值选项和多余位置参数。help 无副作用。

- `propose --db PATH --config FILE`：从 JSON 文件载入候选，校验再写；没有 --config 不读取环境猜配置。
- `show --db PATH`
- `confirm --db PATH --revision N --by USER --evidence TEXT`
- `revoke --db PATH --reason TEXT`
- `check --db PATH --host HOST --revision N`
- `history --db PATH`
- `--help` / `help`

CLI 只提供配置持久化，不启动任何子进程、网络请求或模型调用，不写 `.pi` / 用户全局配置。确认由技能在用户明确答复后调用；本地证据是审计记录，不是身份认证或安全沙箱。

## 实现子智能体任务

- 读：`AGENTS.md`、`docs/requirements.md`、本任务。

> 归档注：以上为原任务的历史只读清单，不是重新执行授权。`docs/requirements.md`全文现保存为本机输入`O-REQ-SOURCE-6D2C54BAE13A`；[查询方式及无本库克隆的使用边界](../../README.md#本项目自管理)。原接口、命令与验收要求不变，当前计划读取数据库。

- 只可写：`package.json`、`src/runtime-config.js`、`src/store.js`、`src/cli.js`、`config/runtime.example.json`、`test/implementation.test.js`。
- 实现单元测试，使用临时目录 / 内存 SQLite；不得写实际用户数据，不得新增依赖。
- 验收命令：`node --test test/implementation.test.js`，CLI help 与 propose/show/confirm/check/revoke 烟测。
- 交付：简短 PDCA 行动摘要、修改文件、实际测试命令与结果、已知限制。不得修改任务契约以掩盖失败。

## 独立测试子智能体任务

- 实现完成后另起上下文。读：需求、任务、实现代码。
- 只可写：`test/acceptance.test.js` 和 `.pm/reviews/runtime-onboarding.md`；不得改实现或放宽契约。
- 覆盖：首用 pending、正常确认、缺确认阻断、宿主变化、stale revision、重复/撤销后确认、换配置重确认、重开持久化、审计与失败原子性、恶意引号/SQL 字符、无效输入、未知敏感字段、CLI 成功/失败退出码、参数严格解析、帮助无副作用、并发连接版本保护。
- 发现问题报告最小复现，新增失败用例；由主智能体安排修复。测试不能调用模型/联网。
- 交付：PDCA 摘要、命令与计数、缺陷与风险；原始日志只留本地 `.pm/`。

## 压缩与安全边界

本次开发 `.pi/settings.json` 使用已由模型注册表确认的 contextWindow=272000，针对 astra/sol 配置 reserveTokens=136001；pi 的严格 `>` 判断因此在整数用量达到 136000 时触发。它在宿主检查点工作，不是每个生成 token 都实时触发。

新子进程使用 `--approve` 显式加载该项目配置；主会话要 `/reload` 或重启才能确认加载。禁止据此声称其他平台已支持自动压缩。任务限制是协作约定，不是 OS 沙箱。
