# T-004 最低 Node 版本兼容性验收

结论：**主智能体验收通过，限Linux x64、精确Node22.13.0与26.13.1。** 最低版本原先的CLI输出缺陷已修复，未提高`package.json`声明的`>=22.13.0`下限，未改旧97项断言。

## 范围与实际环境

| Node | 原生SQLite | 主控全量 | 主控独立文件 | 主控中文/空格完整副本 |
| --- | --- | ---: | ---: | ---: |
| 22.13.0 | 3.47.2 | 107/107 | 6/6 | 107/107 |
| 26.13.1 | 3.54.1 | 107/107 | 6/6 | 107/107 |

107项 = 原97项 + 兼容性实现自测4项 + 独立验收6项。上述正常验收均exit0、失败/取消/跳过为0；两版本另外单跑原六文件均97/97，17个JS文件分别通过语法检查。

测试子进程移除继承的`NODE_OPTIONS`、`NODE_NO_WARNINGS`、`NODE_REDIRECT_WARNINGS`、`NODE_PENDING_DEPRECATION`，不依赖外部静音配置。没有打印其它环境值、修改全局Node/PATH或引入项目依赖。

Node22来自[官方发行目录](https://nodejs.org/dist/v22.13.0/)的Linux x64包，并与同站`SHASUMS256.txt`匹配SHA-256：`3ff0d57063c33313d73d0bdcebc4c778ad6be948234584694a042c6fe57164f6`。仅在忽略目录提供测试二进制；**HTTPS校验和核对不是独立签名验证**。

## 保留的失败与改进历史

1. **首次独立矩阵**：Node22原仓库及中文空格副本均91/97、6失败；Node26两处均97/97。Node22原生SQLite提示使成功命令stderr多2行、失败命令变为业务JSON加2行提示，且顺序不固定。业务API/错误码/数据操作在本轮探针中未见差异。
2. **诊断静音**：显式`NODE_NO_WARNINGS=1`时Node22可过97/97，只用于定位原因，未算作默认协议通过。
3. **CLI窄范围修复**：两版本第一次全量107/107；随后主控发现一条独立用例的覆盖证据不足：preload中的`setImmediate`在Node22实测早于初始化，且发出的两参数warning不是过滤器匹配的四参数形态。该107结果是真实历史，但不能证明当时已验证两个版本的初始化后行为。
4. **独立测试补强**：以CLI成功响应或业务失败JSON写入后的明确同步信号，触发精确四参数warning；断言处理函数已恢复、触发一次、事件顺序和原始退出码。主控重跑双版本全量及副本均107/107。

旧报告、原始失败和中间107结果均保留在本地，没有改写为仿佛首次即完整通过。

## BUG-NODE-001实现边界

新增`src/sqlite-cli.js`，由两套CLI和seed在参数/文件预验证之后、加载store之前调用：

- 同步预加载内建`node:sqlite`，不跨`await`持有全局hook。
- 只处理实际观测的**四参数**调用：精确消息`SQLite is an experimental feature and might change at any time`、`ExperimentalWarning`、undefined code、undefined ctor。
- 其它消息、type、自定义code/ctor、Error或选项对象等均交给原函数；不宽泛过滤所有实验性提示。
- loader返回值和异常原样传播，成功/失败均在`finally`恢复原`process.emitWarning`。
- help与前置参数错误不因此加载SQLite或建库；不设置全局静音环境变量或永久删除warning监听器。
- 直接store库没有导入这个CLI helper，原生SQLite提示行为保留。独立对照在Node22观察到native/library均1次，Node26均0次。

`prepareSqliteCli(loadSqlite?)`是CLI内部同步接口，注入loader用于测试，不是新增项目业务API。数据库schema、业务修订/审计、用户确认门禁、工作量口径均未变。原六个测试文件以及store/validation/workload核心与修复前基线逐字节相同。

未知或由宿主注入的其它warning仍如实输出；不能把本次默认环境的JSON协议验收扩大为“任何外部注入都不会影响stderr”。

## 独立性与主控复验

四个独立sol子任务分别完成初始取证、实现/自测、独立复核、测试时序补强；均核对实际模型`openai-codex/gpt-5.6-sol`、exit0、正常stop、未abort。实现与独立测试写入范围分离；主控负责契约、真实计划、源码审阅和最终验收。

主控实际完成：

- 双版本原97、全量107、独立6与中文空格副本107。
- 不可变旧源码临时副本：Node22再次91/97、6失败；新增CLI-only组0/1，真实命中stderr协议断言而非缺新helper的import错误。Node26对应97/97及1/1。
- 临时故意省略helper恢复的反例：两版本加强组均0/1，实际warning计数0而预期1；证明新组能检测初始化窗口外的永久静音。真实实现未被修改。
- 两套CLI、seed成功及错误单行JSON；临时工作量例子5点总量/2点完成/40%，过期版本拒绝；临时runtime pending→confirmed→revoked，项目revision仍为2；seed拒绝覆盖。
- 两版本各17个JS语法检查，原六测试/核心字节一致性，临时目录清理。

所有合成用户批准和数据库均位于临时项目，**未用于真实项目的runtime或工作量确认**。完整原始输出、校验记录和检查脚本保留于忽略的`.pm/`，不提交数据库、会话或日志。

## 可复现命令

准备对应版本的Node可执行文件，在仓库根目录分别执行（Linux）：

```sh
env -u NODE_OPTIONS -u NODE_NO_WARNINGS -u NODE_REDIRECT_WARNINGS -u NODE_PENDING_DEPRECATION \
  /absolute/path/to/node --test --test-reporter=tap
```

独立文件：`node --test test/node-compatibility-acceptance.test.js`。无须`npm install`。完整约束见[T-004任务](../tasks/004-node-compatibility.md)。

## 未覆盖范围

- 其它Node补丁/主版本、系统/架构及其它智能体宿主未纳入本矩阵。
- 同步窄窗口不是安全沙箱；未保证对抗恶意代码篡改进程全局函数。
- 没有新增产品调度、暂停/恢复、跨宿主自动压缩或问题风险专门流程。
- 最低版本风险闭环不代表整个技能完成，也不批准任何新增叶子权重或真实runtime配置。
