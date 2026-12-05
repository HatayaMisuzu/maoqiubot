# 文档与架构索引

本目录汇集小毛球 Bot 工作台的核心设计说明、接口契约与阶段验收快照。

## 现行说明与契约

| 文档 | 内容说明 |
| --- | --- |
| [项目总览与启动指南](../README.md) | 本地启动、Windows 桌面打包、主聊与工作区功能、脚本与环境变量 |
| [会话、原生连接器与 Bot 设置](sessions.md) | 主/侧聊与工作话题、Codex/DSH/Hermes/API 工作 Bot 能力矩阵、SQLite 数据与 HTTP 协议 |
| [第三阶段能力与接口指南](phase3.md) | 外部模型协议、协调模式、记忆候选、事项提醒、插件与审批接口 |
| [毛球之家公共 API](../server/home/API.md) | 项目/个人资料投递、检索分页、空间编辑/恢复、项目授权与 Bot 通信接口 |
| [DSH 官方 ACP 接入](../connector/DSH.md) | DSH `dsh --profile acp` 配置、`MAOQIU_DSH_EXECUTABLE`、OpenCode Go / Console 说明与排错 |
| [Hermes Agent 接入](../connector/HERMES.md) | `hermes acp` 配置、`HERMES_HOME` 与连接超时排查 |
| [扩展使用与插件 SDK](../plugins/README.md) | Playwright、GitHub、Context7 和自配 MCP、工具授权、插件与 Skill 清单及声明式 API |
| [任务板、工作资源及长期岗位](workboard-model-hub.md) | 独立插件安装、运行和验收、岗位成长、桌面升级与恢复 |
| [网页插件说明](../plugins/web/README.md) | Brave / SearXNG 搜索配置、公开网页读取与代理设置 |
| [本机文档工具指南](../plugins/document-tools/README.md) | MarkItDown、ripgrep、Pandoc、LibreOffice 依赖与交付物历史版本操作 |
| [第三方许可证声明](../THIRD_PARTY_NOTICES.md) | 运行时依赖、Electron、Orca 复用代码与历史 CC Switch 归属许可信息 |

## 历史验收快照

以下文档记录对应里程碑完成时的基线、实测环境与验收记录，仅作历史溯源，不再随后续改动重写：

- [Hermes Agent 接入与验收](hermes-integration-report.md)
- [Orca 复用与小毛球升级验收](orca-reuse-report.md)
- [会话升级验收报告](session-upgrade-report.md)
- [工作台稳定性修复与验收](stability-repair-report.md)
- [Codex 供应商切换与桌面发行验收](provider-stability-repair-report.md)
- [上下文引擎、自动化与持续目标升级报告](context-automation-goals-report.md)
- [v12 后续修复执行报告（F01–F05 归档）](reports/v12-followup-report.md)
- [多 Bot 体系、协作与工具能力升级验收报告](multibot-upgrade-report.md)
- [多 Bot 安全、协作与工具能力收尾验收报告](multibot-closeout-report.md)
- [v19 综合优化与大规模插件架构验收报告](reports/v19-autonomy-plugin-optimization-report.md)
- [v19 收尾与两批可选插件验收](reports/v19-followup-and-plugin-packs.md)

## 运行架构（三进程协同 + 原生内置 Agent 模型管理）

```text
+-----------------------------------+      HTTP / SSE / /login (本机 127.0.0.1)
|  desktop/main.cjs (Electron 45)   | -------------------------------------------+
|  系统托盘 · Worktree · IPC 桥接    |                                            v
+-----------------------------------+                           +-------------------------------+
                                                                |  server/index.ts (Node 22)    |
                                                                |  HTTP/SSE · web-demo 静态 UI   |
                                                                |  server/agent-models/ 原生管理 |
                                                                |  SQLite workbench.sqlite v16  |
                                                                +---------------+---------------+
                                                                                ^
                                                                                | WebSocket (/api/v1/node)
                                                                +---------------+---------------+
                                                                |  connector/index.ts (Node)    |
                                                                |  本地排队 SQLite node-local v2 |
                                                                |  驱动 Codex / DSH / Hermes     |
                                                                +-------------------------------+
```

- **桌面宿主 (`desktop/`)**：Electron 主进程托管内嵌服务端与本机连接器；外接 Agent（Codex / DSH / Hermes）的供应商目录、模型发现、推理强度、局部安全应用与历史 CC Switch 数据迁移均原生内置在 `server/agent-models/` 与 `web-demo/agent-management.js` 中，不再附带或依赖独立的 `agent-manager.exe`。`dist/` 目录仅保留最新完整包 `dist/Xiaomaoqiu-win32-x64/`，旧发行包归档至 `backups/desktop-packages/`，打包暂存位于 `build/`。直接通过浏览器访问 `npm.cmd run local` / `npm.cmd start` 时，同样可通过「Bot 监控」弹窗管理已接入实例的模型与供应商。
- **数据与状态**：主库为 `<data>/workbench.sqlite`（当前 `PRAGMA user_version = 16`，包含多 Bot、共享项目规范、隔离工作记忆、协作与交付物历史版本）。连接器状态与本地命令映射保存在 `<data>/node-local`（`PRAGMA user_version = 2`），桌面连接器配置保存在 `<data>/desktop-connector.json`（可用 `MAOQIU_CONNECTOR_CONFIG` 覆盖）。上下文参数保存在 `<data>/context-settings.json`，MCP 连接与工具授权保存在 `<data>/plugins.json`。

## 常用环境变量速查

| 变量名 | 用途 |
| --- | --- |
| `MAOQIU_DATA` | 指定工作台 SQLite、附件、模型及插件配置的数据目录（默认 `data/`，打包独立运行时用应用用户目录） |
| `MAOQIU_CONNECTOR_CONFIG` | 指定连接器 JSON 文件路径（覆盖默认的 `<data>/desktop-connector.json` 或示例配置） |
| `MAOQIU_DESKTOP_PROFILE` | 指定 Electron `userData` 目录，用于多实例或隔离测试 |
| `MAOQIU_DSH_EXECUTABLE` | 指定 DSH 官方可执行文件绝对路径（如 `dsh.cmd`） |
| `MAOQIU_CHAT_CODEX` | 覆盖内置 Codex 主聊可执行程序路径（默认 `codex`） |
| `MAOQIU_SAFE_PLUGINS` | 设为 `1` 时暂停加载全部外部扩展代码 |
| `MAOQIU_PACKAGE_OUT` | 覆盖 `npm run package:desktop` 输出目录（默认 `dist/`） |
| `MAOQIU_PACKAGE_ARCHIVE` | 覆盖 `npm run package:desktop` 归档旧包的目录（默认 `backups/desktop-packages/`） |
| `MAOQIU_MODEL_KEY_*` | 在启动环境中为自定义主聊模型提供密钥（不会随连接器传入子 Agent 环境） |
| `MAOQIU_PLUGIN_KEY_*` | 为插件 / 声明式业务 API 提供密钥（从 Codex 主聊与连接器子进程环境中剥离） |
| `MAOQIU_MCP_KEY_*` | 为远程 MCP 提供凭据，连接设置仅保存变量名 |
| `OWNER_TOKEN` / `NODE_TOKEN` | 本机脚本调用 HTTP API 或连接器鉴权令牌（默认由 `<data>/access.local.json` 读取） |
