# 模块状态与未完成范围

| 模块 | 状态 | 本包实际交付 |
| --- | --- | --- |
| 提供的 OpenAPI 3 JSON → 指定 operation → httpTools 草稿 | A | 离线纯转换；生成物通过实际宿主 declarativeTool 校验；不自行安装配置 |
| 参数、固定字段 JSON body、Bearer 环境变量引用、outputPath | A | 仅宿主可表达的子集；组合 schema/复杂映射明确拒绝 |
| 官方 API/MCP、分页、失败退避与复杂流程 | B | Skill 编排建议；没有把宿主不支持的分页/重试伪装成 manifest 字段 |
| 固定授权 HTTP GET 健康、DNS、TLS 信息 | C | 独立受限后端，实际 DNS/loopback HTTP 测试；拒绝重定向和明确列出的云元数据主机/IP（列表不是完整云防护）；不注册进 SDK，外部 TLS 未验证 |
| 任意主机端口探测、服务日志/控制 | B | 交已授权工作台；本包未实现扫描或控制器 |
| Webhook 接入 | B | 工作流说明，尚无已接宿主的 receiver；实际外部 Webhook 未验证 |

本包不提供任意 URL 或命令代理，不代替宿主 HTTP 安全策略。在线 OpenAPI 描述应由已有授权工具读取后传入转换器。
