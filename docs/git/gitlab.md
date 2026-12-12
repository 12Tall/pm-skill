# GitLab：有限认证与runner预览

此有限预览覆盖认证、只读project/Issue/MR/pipeline查询和runner可用性指导。

| 已核实范围 | 状态 |
| --- | --- |
| GitLab.com `glab` PAT认证 | 已核实 |
| 官方公开项目只读查询 | 已核实，含merged-results pipeline |
| 私有项目元数据 | 现有更宽PAT读取通过；未验证专用`read_api` Token |
| runner行为 | 未核实 |
| 同仓库写入冒烟 | 单独获准后已通过SSH push、Draft MR创建、API核实并关闭未合并 |
| 不因此支持 | Issue到MR自动化、Fork写入、GitLab CI变更或runner管理 |

| 主题 | 规则 |
| --- | --- |
| API检查 | 使用目标实例现有PAT登录，或按[Token权限指南](authentication.md)新登录 |
| 只读scope | 优先`read_api` |
| 新Token前 | 展示精确实例、project和scope，等待用户选择 |
| 到期日 | 新PAT审批清单须含明确日期；实例允许时默认365天，但仍须用户确认实际日期 |
| 更严格限制 | 遵守实例上限或用户选择的更短期限 |
| 到期替换 | Token到期后，配置替代项前先问 |
| 禁止扩权 | 只读核验不请求`api`或Git写scope |
| Git-only | Git传输已可用时，不要求PAT |
| 访问核验 | 对明确目标执行获准的project metadata读取，不用写入或pipeline trigger探测 |
| 读取失败 | 不因此扩大Token scope |
| 登录复用 | 复用可用登录，绝不显示Token值 |

## CI与runner

| 主题 | 规则 |
| --- | --- |
| pipeline选择 | 使用目标MR详情及MR专属pipeline列表，不用分支最新运行 |
| 重查 | 读取详情后，再核对当前head和关联pipeline |
| merged results | SHA不同则核实MR merge ref，并确认临时merge commit包含当前MR head |
| 归属不足 | 报告未确认，不把pipeline成功归给当前修订 |
| runner范围 | 考虑符合条件的instance、group和project runner |
| 没有runner | 保持依赖runner的执行未配置，并解释限制 |
| 无法确定 | 报告未知；空列表或API可见性不足不能证明不存在 |
| 历史读取 | 获准读取已有pipeline与runner可用性是两件事 |
| 添加runner | 提醒更新本指南，并在目标实例核实真实pipeline |
| 禁止 | 未经独立范围和同意，不安装、注册、启用或替换runner |
