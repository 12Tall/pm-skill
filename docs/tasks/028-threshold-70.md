# T-028：运行配置压缩阈值 0.5 → 0.7

需求：用户原话“change to 70%”（2026-12-07），针对运行配置字段`compaction.threshold`。

| 路径 | 0.7 | 0.5 | 其它值（含字符串"0.7"） |
| --- | --- | --- | --- |
| `validateConfig`、`RuntimeStore.propose`、CLI `propose` | 接受，原样返回0.7 | `INVALID_CONFIG` | `INVALID_CONFIG` |
| 读取已存配置：`get` `confirm` `revoke` `assertConfirmed`及CLI `show` `confirm` `revoke` `check` | 可用 | 可用，原样返回0.5，不改写 | `INVALID_STATE` |

| 项 | 规则 |
| --- | --- |
| 其余字段与校验 | 不变；已存0.5配置的其它字段仍严格校验 |
| 旧配置上再次`propose`（0.7） | revision + 1，变pending，旧确认清除 |
| 被拒绝的`propose` | 不改变已存配置、revision与历史 |
| 数据库 | schema不变，打开或查询不迁移数据 |
| 错误信息 | `compaction.threshold must be 0.7` |
| `schemaVersion` | 仍为1 |
| 读取旧值的函数 | `src/runtime-config.js`导出`validateStoredConfig` |
| `config/runtime.example.json` | 0.7 |

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/runtime-config.js` `src/store.js` `config/runtime.example.json` `test/implementation.test.js` `test/project-store.test.js` `test/evolve.test.js` `test/runtime-onboarding-journey.test.js` |
| 独立测试 | `test/acceptance.test.js` `test/evolve-acceptance.test.js` `test/runtime-onboarding-journey-acceptance.test.js` |

既有测试中新提案用0.7；原来断言“0.7被拒绝”的用例改为断言0.5被拒绝。不删除或放宽其它断言。旧库用例须直接写入0.5的已存行来构造。
