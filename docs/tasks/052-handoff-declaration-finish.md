# T-052：交接声明收尾与UX原文交付

来源：`IMPR-L4`，`U-UXSRC-L4`。候选代码与自测已存在；本任务补独立测试、审查和修复。

```
T015契约 ─┬─► 核对候选、修复 ─┐
          └─► 独立测试（不看候选）─┴─► 合并核对 ─► 审查 ─► 交付
```

| 项 | 规则 |
| --- | --- |
| 技术契约 | [T-015设计](../designs/015-handoff-declaration.md)的API、字段、限额、诊断、错误码，全部不变 |
| 验收维度 | [T-015任务](015-handoff-declaration.md)第4节H01–H31逐条有测试；H32只要求Node 22.13.0与26.13.1通过、中文空格路径可用 |
| 不再适用 | T-015、T-016中的额度、单次worker、`.pm/`报告、READY交付、最小副本等流程规定；只是历史，不要照做 |
| 范围 | 三个同步纯函数；只导入`./evidence-inventory.js`；不读文件、不派工、不调用模型、不批准产品 |
| 历史 | T-016的过程越界（`T016-SCOPE-001`）与未接受结论保留，不改写；本任务是新的验收 |

## 文档

| 文件 | 改动 |
| --- | --- |
| `docs/handoff-declaration.md` | 改为中文；只写实际行为与限制；表格优先；附一个可运行的最小例子 |
| `docs/tasks/016-handoff-declaration.md` `docs/reports/016-handoff-declaration.md` | 正文不变；标题下加一行“后续（2026-12-08）”，指向本任务 |
| `README.md` `SKILL.md` | T016从“不能做/不可用”移到可用：仅API，只检查声明，不读真实文件、不批准产品；T005仍不可用 |
| `docs/sources/ux-expert-v2.1.0.md` | 字节不变；用户已允许再分发 |
| `docs/roles/ux-expert.md` `docs/ux-scope.md` | 原文现已在仓库：恢复指向它的链接，去掉“仅本机”“未提交”的说法；角色仍未安装、未调用 |

## 分工

| 角色 | 可写文件 |
| --- | --- |
| 实现 | `src/handoff-declaration.js` `test/handoff-declaration.test.js`，以及上表文档（UX原文除外） |
| 独立测试 | `test/handoff-declaration-acceptance.test.js` |

不改现有断言的含义；不改其它文件。
