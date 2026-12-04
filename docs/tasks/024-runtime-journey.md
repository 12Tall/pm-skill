# T024 / IMPR-C3：运行配置上手链路

## 目标与前置

本轮用户“按你的推荐做”承接C1→C3→H1。此文件是执行契约，不是另一份待办真源；状态以本项目SQLite为准。**C1完成主控验收后才启动本任务worker**。若发现影响本链路的产品缺陷则报告阻塞，不顺手修改产品。

相关需求：R012/R013/R014（首次配置、宿主/模型可替换及明确确认），R008/R010的配置声明边界；登记节点IMPR-C3，历史T001与T019明确未覆盖的runtime使用链路。使用固定干净包`dist/pm-skill-8b47fe6/pm-skill`，源提交`8b47fe621ba18d36e3f253bf504157db1e636a43`。

只用全新合成项目，通过项目CLI `init/info`获取dbPath，再使用runtime CLI `src/cli.js`。不读取真实项目库、不继承本仓库配置、不实际调用被声明的模型、不改变宿主设置、不实现调度器或压缩。所有虚拟用户/确认/模型/验收字段明确标注`SYNTHETIC TEST ONLY`；不拿合成确认给真实用户授权。

## 预定验收

1. 新中文空格项目先init/info；runtime show为null、history空。展示合成完整候选后propose，输出pending完整profile，检查未确认check拒绝；展示/提案不是确认。
2. 用明确合成答复confirm当前**runtime** revision；核对confirmedBy/confirmationEvidence及完整profile，正常check与重开show一致。每条CLI成功单行JSON且stderr空，拒绝stdout空、stderr单行error JSON、非零code、无signal/error超时。
3. 错误revision确认、重复确认、未确认check、已确认的错误宿主与错误revision check、撤销后check及原地reconfirm均拒绝；比较完整profile与history，失败不新增审计或改变字段。
4. 模型/宿主/dispatchMode变化重新propose，旧确认清除；新版本未确认不能check。再次合成确认后允许新宿主；同配置再次提案仍增版本且清旧确认。revoke清确认并保留历史；重新propose→confirm可恢复。
5. 先让项目revision与runtime revision明确不同：runtime操作不改变项目info/tree/brief/next/history/progress；项目apply不改变runtime profile/history。误把项目revision传入runtime会stale，误把runtime revision用于项目expectedRevision也stale，失败原子性均完整比较。版本偶然相等不算证明版本可混用。
6. 第二个独立合成项目不继承第一项目runtime或确认。runtime表首次初始化不冒充物理文件零变化；只断言项目可观察数据和审计不变，不直接SQL读写。
7. 缺失/未知参数、无效候选（未知合成敏感键、阈值0.7、未经声明的次数字段）在写前拒绝；只使用无秘密哨兵并核对错误不回显值。runtime v1仍只接受0.5且能力unknown，不能据此声称70%/5次策略实现。已有T001单元/独立套件不重跑、不重新声称全部回归。
8. Linux x64精确Node22.13.0和26.13.1双版本、新独立根、零skip。只接受当次原始命令证据；历史成绩不累计。

## 分工与范围

主控只规划、提供最小来源摘要、审核/复跑与记录。实现、独立测试分别使用新`openai-codex/gpt-5.6-sol`上下文，依次启动；每次1190秒加10秒终止清理，一次启动，关闭该次运行的自动重试，不修改用户/项目宿主配置。失败保留现场；终止不是暂停。禁止子任务再次派工。

- 实现公开仅可新增`test/runtime-onboarding-journey.test.js`、定点更新`docs/testing.md`；私有仅写`.pm/reports/c3-runtime-20261204/implementer/`。
- 独立测试公开仅可新增`test/runtime-onboarding-journey-acceptance.test.js`；私有仅写`.pm/reports/c3-runtime-20261204/tester/`。先读契约写DESIGNED.md，再读实现候选；不读实现者私有记录，不改实现。
- 两者可读本契约、`docs/runtime-onboarding.md`、`docs/tasks/001-runtime-onboarding.md`、`docs/project-database.md`、固定包与主控提供的干净基准；不得读取真实数据库、历史会话/私有证据或凭据。
- 主控可写本契约、`docs/reports/024-runtime-journey.md`、本轮私有证据根及兼容项目CLI的原子状态批次。不代写测试。
- 产品源码、既有测试/契约、package.json、固定dist及所有旧候选不变。无Git提交/推送/打包/发布。文件范围是协作约定，不是OS沙箱。

## 接口、命令与交接

沿用显式环境变量`PM_SKILL_BUNDLE`与`PM_JOURNEY_ROOT`：规范绝对包目录、已存在父目录下的尚不存在根；不选择默认真实路径。每个测试文件单独运行、使用不同根，只通过固定包CLI，不import开发树模块。运行前复制已审查package.json与候选到新干净私有副本。

分别以`/home/doumiao2/pm-skill/.pm/tools/node-v22.13.0/bin/node`与`/home/doumiao2/.local/share/fnm/node-versions/v26.13.1/installation/bin/node`执行：

```sh
node --test --test-reporter=tap test/runtime-onboarding-journey.test.js
node --test --test-reporter=tap test/runtime-onboarding-journey-acceptance.test.js
```

不运行默认/通配测试、不安装依赖。实现阶段独立文件标not_run。普通子命令≤20秒、测试/CLI≤120秒（spawnSync单位毫秒，bash工具单位秒）。每条外层/内部子命令记录binary/args/cwd/version/timeout/duration/exit/signal/error，保存原始stdout/stderr及字节/SHA、索引；不输出环境值，仅列删除的NODE_OPTIONS/NODE_NO_WARNINGS/NODE_REDIRECT_WARNINGS/NODE_PENDING_DEPRECATION。TMPDIR/TMP/TEMP均在该次私有根。

worker输出PLAN或DESIGNED、REPORT.md、RESULT.json，含ready、覆盖映射、各Node实际计数、文件大小/SHA、失败及纠正、未测/阻塞。自己夹具出错，先保存旧文件与红结果再修正；产品问题不改产品、不弱化断言。主控验证正常终态/实际模型/工具起止与文件范围，完整审查后双Node新副本复跑，才记录C3完成。交付提供前后对比及限制，截图不适用。运行声明不是模型可用性、身份认证、调度器或压缩的验收。
