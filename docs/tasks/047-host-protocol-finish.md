# T-047：宿主协议收尾（HP-001）

来源：`IMPR-L2`，`U-UNBLOCK-L2-L3`。候选代码与测试已存在；本任务完成独立核对、审查和修复。

| 项 | 规则 |
| --- | --- |
| 技术契约 | [T-009](009-host-protocol.md) 中的API、字段、枚举、状态语义、错误码，全部不变 |
| 不再适用 | 旧文档中的额度、单次worker、`.pm/`报告、READY、文件前缀等流程规定；只是历史，不要照做 |
| 范围 | 纯函数协议；不派工、不调用模型、不暂停进程、不读写计划库 |
| 必须成立 | 六个公开入口对12000层的畸形对象与数组都返回契约规定的错误码，不泄漏`RangeError`；合法输入的结果不变（[HP-001](009-host-protocol-hp001.md)的技术部分） |
| 文档 | `docs/host-protocol.md`只写实际行为与限制，少文字、多用表格和图；去掉指向不存在文件的链接和过程记录 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/host-protocol.js` `test/host-protocol.test.js` `docs/host-protocol.md` |
| 独立测试 | `test/host-protocol-acceptance.test.js` |

不改现有断言的含义；不改其它文件。
