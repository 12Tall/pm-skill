# Gitea：未核实预览

这是流程预览，不声称支持任何在线实例。使用本角色的共同授权与开发规则。

| 规则 | 要求 |
| --- | --- |
| 安装与登录 | 不代用户安装或登录`tea` |
| 本地核对 | 依赖flag前先查`tea --version`和命令帮助 |
| 初始参考 | 已发布的v0.16.0源码 |

## SSH与浏览器流程：无需API登录

| 主题 | 规则 |
| --- | --- |
| SSH用途 | 只用于Git传输；SSH key不能认证`tea`或Gitea API |
| 私有页面需求 | 用户能打开而智能体不能读取时，请用户提供Issue要求或验收条件 |
| 凭据 | 不读取浏览器凭据，不索取Token |
| 浏览器后备 | 用户可自己开PR和查CI；只报告用户确认的结果，不推断 |

SSH排障先运行以下命令。其它实例须替换为已核实的host、port和SSH user。

```sh
ssh -T -o StrictHostKeyChecking=yes -o UpdateHostKeys=no git@gitea.com
```

| 结果 | 处理 |
| --- | --- |
| host key失败 | 独立核实服务器指纹 |
| `Permission denied (publickey)` | 账号认证失败 |
| 欢迎语含预期账号 | 即使拒绝交互shell或非零退出，也可能表示认证成功 |
| 下一步 | 对精确仓库执行获准的只读`git ls-remote`核实仓库访问 |
| 禁止 | 不关闭验证，不在缺少单独授权时上传key |

本地实现和自审后，仅在已明确授权精确SSH目标与分支时push。现有Fork流程须push到Fork，不是upstream。

为草稿PR而push前，也执行下文草稿保护门禁。未知时，询问交付普通PR还是保留本地改动。

获准push后，交付源仓库和分支、upstream和base、head SHA，以及建议的PR标题和说明。

不得声称已替用户创建PR或核实CI。下文CLI/API步骤是独立认证预览，不是SSH加浏览器路径的要求。

## 联网前解析目标

| 顺序 | 规则 |
| --- | --- |
| 1 | 使用用户明确要求的实例和仓库 |
| 2 | 没有明确目标时，可使用无歧义的项目默认目标 |
| 默认目标 | 只是路由信息，不是授权 |
| remote | 检查项目本地remote；需要时分别核实fetch和push URL |
| 含糊或冲突 | 平台、实例、namespace或destination不一致时先问 |
| 禁止 | 不假定`origin`，不把凭据发送到其它实例 |

| 流程 | 规则 |
| --- | --- |
| 同仓库 | 已核实仓库同时作为source和destination |
| Fork | 用同实例的获准只读元数据确认现有source Fork与destination关系 |
| Fork写入 | 只push到该Fork，并向upstream建PR |
| 禁止 | 不创建Fork；push失败后不静默切换remote |

## push前

| 步骤 | 要求 |
| --- | --- |
| 1 目标 | 确认source repo/branch、upstream repo、base branch及push和开PR权限 |
| 1 Fork | 确认授权覆盖两个仓库；核验失败时保留本地工作 |
| 2 草稿证据 | 取得可信的实例证据，证明`WIP:`被视为草稿并阻止合并 |
| 2 不充分证据 | `tea --draft`、服务器版本、上游文档默认值和`WIP:`标题本身都不够 |
| 2 未知 | push前停止，询问开普通PR或保留本地；不通过建PR探测 |
| 3 自审 | 执行共同开发清单；有实质发现或验证受阻时停止 |
| 3 push | 检查与授权就绪后，无强推地push已核实主题分支 |
| 3 建PR | 用已核实upstream和明确选择的login执行`tea pulls create` |
| Fork head | 使用`--head "$fork_owner:$branch"` |
| 同仓库head | 使用`--head "$branch"` |
| base | 始终指定`--base "$base"` |
| draft | 仅确认保护后用`--draft`；不静默重试为普通PR |

## 创建后只读检查

| 主题 | 规则 |
| --- | --- |
| runner不可用 | 保持Actions执行未配置并说明 |
| runner未知 | 明确写未确认；空列表不能排除按需托管runner |
| 用户要加runner | 提醒更新本指南，并在目标实例核实真实运行后才声称支持 |
| 默认行为 | 不安装或注册runner |
| 回读PR | 从upstream读取，报告URL和当前head SHA |
| CI归属 | 只用可归属于该PR和修订的run或commit status |
| Actions证据 | 优先PR关联运行；获准且可用时，runs API可用`head_sha` |
| 相同SHA | push和PR运行可共享SHA；Fork也可能有自己的运行 |
| 禁止替代 | 不用分支最新运行或无关Fork运行替代 |
| 报告状态 | 通过、失败、运行中或未观察到检查；归属含糊时明确说明 |
| 只读边界 | 查CI时不重跑、触发、取消、合并、编辑或push修复 |
