# 兼容矩阵

| 模块 | Linux x64 / 本次 | Windows x64 | macOS |
| --- | --- | --- | --- |
| SDK v1 diff_summary + Skill | Node24.22.1独立通过，真实宿主验收由统一报告补充 | 按Node>=22.18接口兼容，未实机 | 未实机 |
| 本地 Git 适配器 | Git2.43.0（Ubuntu补丁+hatch-git）；可信临时仓库真实通过 | Git for Windows未安装/未测，child.kill不是完整Windows进程树托管 | POSIX路径未实机 |
| 官方GitHub API C | 真实loopback HTTP协议测试通过 | Node fetch接口路径未实机 | 未实机 |
| 既有GitHub MCP B | 配置与Skill静态核对，未连真实测试账号 | 依赖宿主所有者只读PAT和授权仓库 | 同左 |
| 真实远端写入/CI日志 | 无测试仓库授权，未跑；CI重定向下载未实现 | 同左 | 同左 |

宿主缺项目路径/远端授权、凭据代理、受保护分支策略与终端生命周期接口。A只处理显式输入，无文件/网络能力。C没有注册后台假工具。重复导入/卸载由统一隔离宿主测试；不接入生产注册表。

已知限制：本Git版本上游漏洞/发行版回补未证，不能接收不可信仓库；Windows完整进程树回收仍需宿主桥（本地Git命令有超时，但未宣称Windows托管完成）；只接管本实例创建的worktree，已有自定义hooks/config的仓库拒绝处理。
