# 毛球 v19 两批可选插件

两批 ZIP 各含 6 个独立安装 ZIP 和 `packages.json`。从批次 ZIP 解出需要的插件，在主聊「设置 → 插件与 Skill」导入该插件的 ZIP。核对清单中的 SHA-256、工具、Skill 和权限，审查当前版本后启用。`plugin-packs.json` 同时列出原附件、原始单包、成品单包和批次摘要。

Windows 可以用 `Get-FileHash <文件> -Algorithm SHA256` 核对 ZIP。清单记录的是下载文件的哈希，工作台还会报告安装内容的摘要供审查和授信。插件都使用 SDK v1，初次导入时由所有者决定配置、授信与启用。停用会撤回注册项，卸载可通过同一管理界面执行。升级仍走导入、审查及启用流程。可通过工作台的上一版本回退入口恢复保留的版本，并核对权限。

- 批次一含 Data Lab、Document Studio、File Workbench、Local Workbench、Repo Workbench、Web Research。
- 批次二含 Extension Hub、Media Lab、Personal Office、Service Connect、Storage Recovery、Watch Notify。

Document Studio、Media Lab、Personal Office 和 Storage Recovery 提供 Skill 与独立后端，其系统能力需要单独的调用入口及明确权限。各插件目录内的 README、依赖锁和许可说明列出可以直接在宿主使用的功能、平台限制和独立后端要求。Watch Notify 提供宿主事件/条件与独立监控后端。

源码与发包清单位于此目录。在仓库根目录用锁文件安装依赖后运行 `node scripts/build-plugin-packs.mjs`，默认输出到 `build/plugin-packs/`。该命令以固定时间戳生成各单包和批次 ZIP。各包文档的开发测试命令在仓库源码目录运行，测试夹具留在源码中。外部 CLI 与模型文件需另行准备。逐包实测见 [v19 收尾验收报告](../../docs/reports/v19-followup-and-plugin-packs.md)。
