# 第三方声明

本 ZIP 不捆绑 Git、gh、MCP server、Node 或第三方库二进制/源码。新适配源码为 MIT。

| 上游 | 许可证 | 用途/义务 |
| --- | --- | --- |
| Git https://github.com/git/git | GPL-2.0 | 外部CLI；本包未复制其实现。若另行再分发二进制，应提供对应源码及 GPL许可/版权声明，不能仅附本包MIT |
| GitHub CLI https://github.com/cli/cli | MIT | 只读审计工具，未作为本包运行依赖；另行分发保留LICENSE及NOTICE |
| GitHub MCP https://github.com/github/github-mcp-server | MIT | 复用宿主已有托管只读连接；本包不分发服务实现 |
| Node.js https://nodejs.org/ | MIT及随附第三方许可 | 用户运行时；另行分发需随附官方LICENSE/notices |
| GitHub REST API https://docs.github.com/rest | 在线服务条款 | API调用不是代码再分发；访问与写入仍须账号/仓库授权 |

标准Skill与宿主配置示例为本包原创；宿主3331b32只读参考，未复制或改写宿主实现。
