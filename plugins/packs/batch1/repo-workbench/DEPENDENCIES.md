# 依赖锁定、维护和安全复核

A 与 API 适配器：无 npm 依赖；Node 标准库，测试 v24.22.1，契约最低 >=22.18.0。Git CLI 为外部系统依赖，不捆绑、不自动安装。真实测试 Git 2.43.0 / Ubuntu 包 1:2.43.0-1ubuntu7.4（环境附加 hatch-git 防护）；不是全平台认证，也不是推荐生产安全基线。参数兼容基线支持 --initial-branch 的 Git；Windows 未实机。REST 版本头锁为 `2022-11-28`，仅用官方文档中的 repos/issues/pulls/actions/releases API。

维护证据：evidence/git-github.json、gh-github.json、github-mcp.json 由 agent-reach 的 GitHub 只读渠道实际读取，含上游 archived、pushed_at、license。Git/GitHub CLI/MCP 均为活跃上游。宿主既有 GitHub MCP 是托管服务，无法由本 ZIP 锁定部署二进制版本，本包没有伪造版本或 requires 依赖。配置按宿主固定提交3331b32读取。

安全证据：evidence/security.json 实际使用 GitHub Security Advisories 官方 API，读取 Git 30、gh 24、GitHub MCP 2 条公开公告（默认页面，非全量历史）。其中：

- 开发会话的 `evidence/security.json` 记录了 `GHSA-vp2w-7xxj-jvxr`（2026-11-10，high）和受影响版本范围，但本次未能从 OSV 或 GitHub Advisory API 重新取回公告，因此该公告和 Git 2.43.0 的适用性尚未独立核实。发行版回补也未证；C 测试仅自行创建的可信本地 fixture，不能据此处理不可信外来仓库。
- gh 本机2.102.0落在多项2026-11公开公告版本范围，如 `GHSA-4946-22jg-pg7m`，修复2.106.0。本包未把 gh 作为运行依赖；写操作采用独立官方API适配器。gh 仅用于只读上游证据获取。
- GitHub MCP `GHSA-pjp5-fpmr-3349`，修复1.1.2；另有 `GHSA-w4q6-qw23-4rg7` DoS 公告，所查询记录无修复版本。宿主托管服务部署版本不可验证，B配置不等于漏洞认证通过。

本次没有更新系统 Git/gh、修改宿主依赖或绕过 hatch-git。不能把固定依赖版本、可信目录参数检查或 Linux 测试成功解释为 OS 沙箱与无漏洞证明。没有依赖安装脚本或 npm 锁文件，因为 npm 依赖集为空；package.json 精确包版本1.0.0，外部测试版本完整留证。

本次独立复查（2026-12-04）记录于 `evidence/security-recheck-2026-12-04.json`：OSV 对 `git` / `Ubuntu` / `2.43.0-1ubuntu7.4` 返回 HTTP 200、0 条匹配；OSV 漏洞端点及 GitHub Advisory API 对 GHSA-vp2w-7xxj-jvxr 均返回 HTTP 404；Ubuntu changelog 服务对该包版本返回 HTTP 503。先前 `security.json` 中的公告结果不能由本次请求复现。OSV 空结果不等于已证明安全，发行版回补仍未核实；此 Git 版本不能据此用于不可信仓库。
