# 锁定与上游审查

- 本包运行：Node 内置 URL/Buffer；零 npm/pip 生产依赖，无安装脚本。宿主要求 Node >=22.18.0；实测 Node24.22.1/Linux x64。
- B 复用宿主 `@playwright/mcp` **0.0.86**，基线 package-lock.json 锁定传递依赖，插件不另装或升级。Chromium/Edge由宿主受信流程提供，不在ZIP。
- Web Brave/SearXNG 提供商沿现有配置；搜索服务不是插件 requires。SearXNG AGPL-3.0服务器不再分发，使用公共/自有服务需遵循其访问条款。
- Playwright与Playwright MCP Apache-2.0；Agent Skills规范仓库MIT；Context7托管服务版本不可本地锁定，需重新发现工具后授权。
- `upstream-evidence.json` 含官方GitHub维护标志/最近推送、DuckDB等共同核查原始字段及OSV查询。OSV失败如实标未验证；成功的空结果也不等于无漏洞。没有把参考仓库当作安全认证。
- Windows x64有宿主Edge回退；本包纯JS不依赖原生扩展。Windows浏览器/UI及凭据/会话流程未实机。

更新：人工核对宿主锁文件、MCP白名单与输出适配后再更新此包；不假设上游新增工具已获宿主许可。
