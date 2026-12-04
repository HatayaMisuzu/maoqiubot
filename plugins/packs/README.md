# 毛球 v19 两批可选插件

工作台「设置 → 插件与 Skill → 默认可选插件库」随发行版离线提供这 12 个插件。可选择多包，一次生成待审版本，再集中核对版本、内容摘要和变更，明确授权代码和网络能力后启用。暂存不执行代码、不配置账户、不安装系统依赖，也不授予后台任务权限。浏览库或重复安装相同内容不会重新启用用户已停用的插件；现有其他待审草稿会阻止覆盖。

两批 ZIP 各含 6 个独立安装 ZIP 和 `packages.json`。仍可从批次 ZIP 解出需要的插件，在主聊「设置 → 插件与 Skill」导入该插件的 ZIP。核对清单中的 SHA-256、工具、Skill 和权限，审查当前版本后启用。`plugin-packs.json` 同时列出原附件、原始单包、成品单包和批次摘要，以及 SDK、能力、依赖锁、权限、安装内容摘要和逐文件 SHA-256。默认库安装的内容与单包 ZIP 使用同一文件过滤和摘要算法。

Windows 可以用 `Get-FileHash <文件> -Algorithm SHA256` 核对 ZIP。清单记录的是下载文件的哈希，工作台还会报告安装内容的摘要供审查和授信。插件都使用 SDK v1，初次导入时由所有者决定配置、授信与启用。停用会撤回注册项，卸载可通过同一管理界面执行。升级仍走导入、审查及启用流程。可通过工作台的上一版本回退入口恢复保留的版本，并核对权限。

- 批次一含 Data Lab、Document Studio、File Workbench、Local Workbench、Repo Workbench、Web Research。
- 批次二含 Extension Hub、Media Lab、Personal Office、Service Connect、Storage Recovery、Watch Notify。

标记 `controlledBackend` 的包需当前宿主支持，并要求所有者信任其固定安装内容摘要；受控操作仍执行项目、文件、账户及后台授权检查。可执行 JavaScript 的普通插件仍在独立工作子进程中运行，具有故障隔离但不具有 OS 级恶意代码沙箱。各插件目录内的 README、依赖锁、能力矩阵和许可说明列出实际已接入的功能、平台限制及尚未具备的能力；依赖未检测不表示就绪，缺依赖/账户由具体调用返回诊断。

源码与发包清单位于此目录。在仓库根目录用锁文件安装依赖后运行 `node scripts/build-plugin-packs.mjs`，默认输出到 `build/plugin-packs/`。该命令以固定 ZIP 时间戳、排序文件列表生成各单包和批次 ZIP。桌面打包包含相同 12 包，并在发布前比对每包完整内容摘要。各包文档的开发测试命令在仓库源码目录运行，测试夹具留在源码中。外部 CLI 与模型文件需另行准备。

GitHub 的 **Workbench checks** 工作流成功后，提供 **maoqiubot-v19-plugin-packs** artifact，包含 12 个单包 ZIP、2 个批次 ZIP 和 `plugin-packs.json`，保留 30 天。下载需遵循 GitHub 对 Actions artifact 的登录/仓库访问要求；只有实际成功工作流的 artifact 才可作为远端分发证据。逐包实测及当轮实际下载入口见收尾验收报告。
