# T013：证据清单一致性纯数据协议 v1

状态：新增量冻结契约；实现和验收结果另记。需求来源R004/R006/R008/R009/R011/R012/R013/R028/R029、U046增强请求、U049/U050继续指示。工程字段和限额不是用户逐字指定，也不是已实现能力。对应指南ENH-02/09/10的一个窄切片，**不是整个统一交接/宿主增强已完成**。

## 1. 范围与非目标

新增`src/evidence-inventory.js`，只导出两个同步函数：

```js
validateEvidenceInventory(value)
assessEvidenceInventory(value)
```

第一个严格校验输入并返回完全脱离的普通数据副本。第二个执行相同完整校验后，按第4节检查声明的一致性。

纯确定性、无输入修改、无隐式默认/类型转换/路径规范化。源码不import任何模块，不读取文件、process/env/时间/随机数，不使用网络/SQLite/子进程/计时器/SDK/eval/Function，不执行输入代码，无顶层副作用。不得导入受阻的host/expert/ledger模块。

传入inventory、manifest、preserved都是调用方提供的**声明**。本模块不枚举真实文件、不计算真实内容hash、不认证声明者或批准来源，不核验实际作用域/独立性/生命周期，不控制调度，不接受产品或Git交付。纯函数结果不能直接打开旧U045门禁；T012/T005/HP001及原失败不在修改范围。

完整READY schema、模板生成、任务/模型/运行绑定、测试继承语义和真实文件观察器另做后续增量，本切片不假装实现它们。

## 2. 输入公共规则

- 所有对象只接受Object.prototype或null原型；允许冻结对象。业务属性须为自有、可枚举、数据属性。拒绝accessor/symbol键/非枚举业务字段/其它原型/undefined/function/bigint/symbol。
- 数组仅允许Array.prototype或null原型、连续自有可枚举数据索引及内建length；拒绝洞、额外键/symbol/accessor。允许冻结数组。不要求输出保留null原型或冻结状态。
- 支持的标量为null、boolean、string和非负安全整数（拒绝-0）；具体位置再按下表严格限定。无类型转换、裁剪、补字段或自动改正未知键。
- 对象/数组循环拒绝；非循环共享子对象允许，按每次出现独立复制及计数。输出对象为普通对象，数组为普通数组，不保留输入对象引用或同一共享节点的别名。
- 每次调用按单一参数计数：根深度0，最大深度8；最多20000个值节点（对象/数组/标量均计1，数组length不是节点）；字符串**值**累计最多1000000个UTF-16单元。普通对象最多100个自有键；每个字符串属性名最多300个UTF-16单元且不得含NUL。数组长度最多1000，不受普通对象100键限制。
- 对所有输入数据先执行上述有界安全快照/校验，不能让12000层畸形输入导致原生RangeError；不能调用getter。恶意Proxy trap隔离、硬实时/内存隔离不在契约保证内。
- 任何非法输入（含未知字段/版本、重复路径、非法标量/形状/限额）抛出Error，`error.code === 'INVALID_ARGUMENT'`。message不属于稳定接口；不得偶然抛TypeError/RangeError作为契约结果。结构合法但证据不一致按第4节返回blocked，不抛错。

### 2.1 基础类型

`Path`：primitive string，1..300 UTF-16单元，首尾无空白（value.trim()===value），无ASCII控制U+0000..U+001F/U+007F、无未配对UTF-16 surrogate、无反斜线或冒号。以`/`分段，每段非空且不等于`.`或`..`，因此不得是绝对路径、以斜线结尾或含重复斜线。中文、内部空格、合法Unicode允许；按原始字符串大小写敏感比较，不做Unicode规范化、大小写折叠、decode或文件系统解析。

这是逻辑路径格式，不保证所有OS可创建、别名不同、链接无逃逸、TOCTOU安全或权限批准。不要把它称为OS沙箱或通用安全路径解析器。

`Bytes`：0..Number.MAX_SAFE_INTEGER整数，拒绝-0。`Sha256`：恰好64个ASCII小写十六进制字符；拒绝大小写转换、前后空白/换行。它只是字符串声明，不代表已经计算/验证真实内容。

`File`是闭合对象，**三个字段全部必需**：

```js
{ path: Path, bytes: Bytes, sha256: Sha256 }
```

`Files`是0..1000个File的数组，同一数组内path不可重复；同一路径跨数组出现用于比较，允许。`Paths`是0..1000个Path的数组，同一数组内不可重复。所有数组保持输入顺序，不自动排序/去重输入。

### 2.2 唯一输入形状

以下每个对象都是闭合schema，所有列出的键都必需：

```js
{
  contract: 'pm.evidence-inventory',
  version: 1,
  controls: { manifestPath: Path, readyPath: Path },
  inventory: Files,
  manifest: { entries: Files, exclusions: Paths },
  ownedPaths: Paths,
  requiredPaths: Paths,
  preserved: Files
}
```

- controls两路径必须不同；其它跨数组/跨角色重叠允许并按下节逐条判定。
- inventory为调用方声明的当前文件观测快照；不要求每个inventory条目都出现在manifest。
- ownedPaths为调用方声明的完整自有产物盘点；requiredPaths为必须直接出现在manifest中的候选/交接文件。
- preserved为调用方声明的须保持原bytes/hash的先前绑定；可与requiredPaths或ownedPaths重合。
- **唯一允许排除的集合**A是`{controls.manifestPath, controls.readyPath}`。调用方不能通过manifest.exclusions额外排除CHECK、命令记录或其它文件。A的路径身份本身仍是声明，宿主须绑定可信任务契约。
- exclusions可以为0..1000个不同Path；缺少A、包含其它路径属于结构合法但不一致，不通过schema阶段掩盖它。
- requiredPaths可与A重叠；这是一种无法满足的直接清单要求，将以blocked诊断保留，不自动改写要求。

## 3. validateEvidenceInventory

严格执行第2节，返回普通、深度脱离的输入副本。保留所有合法字段值、数组顺序和大小写。无需保持对象键插入顺序。每次返回的新对象和数组与任何输入及前次调用输出均无引用共享；重复输入节点复制为不同输出节点。

本函数仅校验结构，**不执行第4节的关系检查**。例如合法Path不在inventory中，或exclusions多列CHECK，都可通过validate，但assess必须blocked。

## 4. assessEvidenceInventory

先完整执行第2节，再按下表独立检查所有规则。每个触发条件产生`{code, path}`；path始终是触发规则的输入Path，不是JSON pointer。相同(code,path)只保留一次。按code字符串默认UTF-16升序，再按path默认UTF-16升序排序；不使用locale排序。数组/对象输入顺序变化不改变关系诊断结果。

记I为inventory的path→File映射，M为manifest.entries映射，O/R/X分别是ownedPaths/requiredPaths/exclusions集合。A始终只取controls两条路径。

| code | 精确触发条件 |
| --- | --- |
| CONTROL_FILE_UNOBSERVED | 对每个p∈A，p∉I |
| CONTROL_PATH_NOT_OWNED | 对每个p∈A，p∉O |
| EXCLUSION_MISSING | 对每个p∈A，p∉X |
| EXCLUSION_NOT_ALLOWED | 对每个p∈X，p∉A |
| EXCLUDED_ENTRY_PRESENT | 对每个p∈X，p∈M |
| OWN_FILE_UNOBSERVED | 对每个p∈O，p∉I |
| OWN_FILE_OMITTED | 对每个p∈O，p∉A且p∉M；不能改用p∉X跳过未批准的额外排除 |
| REQUIRED_FILE_UNOBSERVED | 对每个p∈R，p∉I |
| REQUIRED_ENTRY_MISSING | 对每个p∈R，p∉M |
| REQUIRED_PATH_EXCLUDED | 对每个p∈R，p∈X |
| MANIFEST_ENTRY_UNOBSERVED | 对每个p∈M，p∉I |
| MANIFEST_METADATA_MISMATCH | 对每个p∈M∩I，bytes或sha256任一不相等 |
| PRESERVED_FILE_UNOBSERVED | 对每个preserved条目p，p∉I |
| PRESERVED_FILE_CHANGED | 对每个preserved条目p∈I，bytes或sha256任一不相等 |

即使同一路径触发多种不同code也全部保留。未触发的理由不能补造。合法无理由时status为`consistent_by_declaration`，否则为`blocked`。

返回闭合普通数据对象，全部字段如下：

```js
{
  status: 'consistent_by_declaration' | 'blocked',
  reasons: [ { code: 上表之一, path: Path } ],
  checked: {
    inventoryFiles: inventory.length,
    manifestEntries: manifest.entries.length,
    ownedPaths: ownedPaths.length,
    requiredPaths: requiredPaths.length,
    preservedFiles: preserved.length
  },
  filesRead: false,
  contentVerified: false,
  hostActionExecuted: false,
  productAccepted: false,
  effects: []
}
```

所有输出深度脱离，任何status都没有执行/授权/验收副作用。语法正确、但刻意伪造得相互一致的hash声明可以得到consistent_by_declaration；这是边界，不是实际文件可信证明。空清单也只在所有上述规则满足时声明一致；不可把它外推为任务/READY完整。

## 5. 本增量验收

实现：`src/evidence-inventory.js`、`test/evidence-inventory.test.js`、`docs/evidence-inventory.md`。独立：`test/evidence-inventory-acceptance.test.js`。主控写本契约与`docs/reports/013-evidence-inventory.md`。不得改其它现存产品/测试/根入口/配置/requirements或旧证据。

至少覆盖以下维度，按真实实测统计顶层test组，不预报固定总数：

1. 完整正例、控制文件存在但不进manifest、必需与自有文件、保留绑定、观察到的额外无关文件。
2. 逐个触发全部14理由、合并多理由、排序去重、输入顺序无关及精确checked计数。
3. 对额外排除CHECK仍返回OWN_FILE_OMITTED/EXCLUSION_NOT_ALLOWED；正确hash不掩盖漏项。
4. 仅bytes不同、仅sha不同、二者不同；缺少观测与元数据不一致理由不能混用。
5. 必需路径与允许排除相冲突、排除路径出现在manifest、控制路径未声明自有。
6. 每层未知键/缺键、类型/版本、每个Files/Paths集合的重复（包括不同metadata同path）；跨集合相同path正常比较。
7. 0/安全整数边界、-0/非安全数、sha大小写/尾换行、Path中文/空格/大小写/规范化区别及所有禁止形态。
8. 普通/null原型/冻结/共享引用正例、普通脱离输出、所有API不修改输入；accessor不调用、symbol/非枚举/稀疏/额外数组字段/循环/其它原型拒绝。
9. 深度/节点/字符串/键/数组限额和12000层畸形对象的受控拒绝；较窄schema限制可能先拒绝，不把不可达的合法边界说成已测试。
10. 两API分工：结构合法但关系错误时validate返回副本、assess为blocked；非法输入两者均INVALID_ARGUMENT。
11. 始终无I/O/旧模块/宿主调用/接受；声明相互一致不等于真实文件存在或内容验证。
12. 两精确Node与中文/空格最小副本；独立测试先设计再读实现，不修改实现/自测/指南或复制自测作独立性证明。

精确二进制：

- `/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node` → v22.13.0
- `/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node` → v26.13.1

每次使用先记录该二进制`--version`；语法用`--check`；产品测试仅显式：

```text
NODE --test --test-reporter=tap test/evidence-inventory.test.js
NODE --test --test-reporter=tap test/evidence-inventory-acceptance.test.js
NODE --test --test-reporter=tap test/evidence-inventory.test.js test/evidence-inventory-acceptance.test.js
```

不运行npm test、通配发现、旧产品或SQLite。最小副本只复制package.json与本轮source/self/independent（实现阶段没有independent不做此复制矩阵），在worker自己的报告根下`中文 空格`目录，核对字节/hash后运行选定命令并清理该副本。

普通/语法/版本20秒，单测试120秒，批次300秒；bash timeout单位为秒，spawnSync.timeout为毫秒。每worker1190秒任务+最多10秒清理；实现一次，正常完成且主控门禁通过后独立一次；不递归、不自动重试、不换模型/安全设置。出现实质缺陷或交付失败保留证据，上报阻塞；主控不得代写产品修复。

最终验收还须实际模型、最终stop、settled非aborted、所有工具/进程结束、队列/重试/限时/设计顺序/作用域/完整交接及原始命令证据。PASS/OS0/绿计数都不是单独充分条件。所有初次失败/修正保留；旧U045门禁及数据库同步DEFERRED不受本模块影响。
