# 小毛球 Bot 工作台

这是 Windows 个人桌面工作台。桌面壳（Electron）、本机服务端（HTTP/SSE/WebSocket）、原生连接器与内置外接 Agent 管理组件协同运行；后端、毛球之家与附件共用一份 SQLite 数据目录（主库 v16，连接器本地库 v2）。工作台区分三类角色：**毛球**（固定主 Bot，负责总控协调与统一交付）、**小毛球**（内置独立子 Bot，支持独立人设/职责/隔离记忆/共享项目规范/有界并行多步工具执行与绑定自动化）以及 **Agent 毛球**（Codex / DSH / Hermes 原生连接器工作 Bot 与外部 API 工作 Bot）。前端 `web-demo/` 通过本机 HTTP 和 SSE 接口与工作台交互（亦支持纯浏览器模式运行，桌面进程管理入口将降级为只读监控视图）。

详细文档结构与架构拓扑见 [docs/README.md](docs/README.md)。

## Windows 桌面版

在项目目录下使用 [Xiaomaoqiu.exe](dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe) 打开桌面窗口。`dist/` 目录仅保留最新且最全的一份成品桌面包（`dist/Xiaomaoqiu-win32-x64`），复制分发包时须保留同目录内的运行库、资源与 `agent-manager` 组件；历史旧包统一归档在 `backups/desktop-packages/`。关闭窗口会收进系统托盘，正在运行的任务会继续执行。从托盘菜单可重新打开窗口、重启连接器或退出工作台。

分发目录位于项目的 `dist/` 下时，桌面版沿用项目的 `data/` 文件夹和连接器配置；移至别处后，默认使用应用的用户数据目录。可通过 `MAOQIU_DATA` 显式指定数据目录，通过 `MAOQIU_CONNECTOR_CONFIG` 指定连接器 JSON，通过 `MAOQIU_DESKTOP_PROFILE` 隔离 Electron 用户配置目录。切换启动方式前应先退出使用同一数据目录的旧进程。

### 源码启动、脚本与打包

需要 Node.js 22.18 或更新版本。内置外接 Agent 管理组件（`agent-manager.exe`）的 Windows x64 源码构建还需要 pnpm、Rust MSVC 工具链和 Windows SDK，需在 x64 Native Tools Command Prompt 或已加载同等工具链的 PowerShell 中执行；DSH 桌面版官方启动器使用其自带运行环境。

```powershell
Set-Location E:\xiaomaoqiu
npm.cmd ci
npm.cmd run build:agent-manager
npm.cmd run desktop
npm.cmd run package:desktop
```

| 脚本命令 | 作用 |
| --- | --- |
| `npm.cmd run desktop` | 启动 Electron 桌面窗口及内置服务端/连接器 |
| `npm.cmd run local` | 启动本机 HTTP 服务与本地连接器（默认端口 `4317`，浏览器模式访问） |
| `npm.cmd start` | 仅启动服务端（不启动默认本地连接器） |
| `npm.cmd run connector` | 独立运行连接器进程（按传入配置或 `MAOQIU_NODE_URL` 连接服务端） |
| `npm.cmd run build:agent-manager` | 在 `build/.agent-manager-work` 拉取/应用 CC Switch 补丁并编译产出 `build/agent-manager/`（含开源许可声明） |
| `npm.cmd run package:desktop` | 先在 `build/` 暂存并校验完整桌面包，再归档 `dist/` 的旧包并发布到 `dist/Xiaomaoqiu-win32-x64` |
| `npm.cmd run backup -- save/restore ...` | 创建或恢复数据库、附件及脱敏连接器配置快照 |
| `npm.cmd run check` | 运行 TypeScript 类型检查（`tsc --noEmit`） |
| `npm.cmd test` | 运行 Node 单元测试套件 |
| `npm.cmd run test:e2e` | 运行 Playwright 浏览器端到端回归测试（Windows 上需先执行 `npx playwright install chromium --only-shell`） |

#### 常用环境变量

- `MAOQIU_DATA`：数据目录路径（默认 `data/`）
- `MAOQIU_CONNECTOR_CONFIG`：指定连接器配置 JSON 路径（覆盖 `<data>/desktop-connector.json`）
- `MAOQIU_DESKTOP_PROFILE`：指定 Electron profile/userData 路径
- `MAOQIU_DSH_EXECUTABLE`：指定 DSH 官方可执行入口路径（如 `dsh.cmd`）
- `MAOQIU_CHAT_CODEX`：指定主聊 Codex CLI 可执行文件名称或路径（默认 `codex`）
- `MAOQIU_SAFE_PLUGINS=1`：安全模式，启动时不加载外部可执行扩展
- `MAOQIU_PACKAGE_OUT`：指定 `dist/` 之外的独立输出目录。打包时只归档该目录内同名的旧发行包
- `MAOQIU_PACKAGE_ARCHIVE`：指定旧包归档目录（默认 `backups/desktop-packages/`）
- `MAOQIU_MODEL_KEY_*` / `MAOQIU_PLUGIN_KEY_*`：分别供主聊外部模型及扩展工具引用的密钥环境变量（自动从 Codex/连接器子进程隔离）
- `MAOQIU_MCP_KEY_*` 为远程 MCP 提供凭据，扩展连接设置仅保存变量名

替换旧包前，先从托盘退出旧版工作台并关闭 Agent 管理窗口。发布失败时打包脚本会尝试恢复旧包。若脚本报告无法恢复，先将目标目录现有内容移到其他位置，再将日志中提示的旧包归档恢复到原路径。数据库回退请使用升级前备份，详见[会话与升级](docs/sessions.md)。

### 外接 Agent 管理与执行实例

桌面端侧栏底部的「Agent 设置」打开集中监控与管理弹窗：可查看本机工作 Bot 状态、待核对运行与按天统计的可用量，或点击「打开管理窗口」启动内置 CC Switch 组件，也可以点击「执行实例与工作区」增删改本机实例配置并点「测试连接」验证握手。浏览器模式下对应入口为「Bot 监控」。

- 配置窗口打开时，工作台会暂停空闲本机连接器；若有运行仍在进行，会提示等待或先停止。若同一种 Agent 配置了多份独立配置目录，可在「目标配置」切换对应实例。
- 从仓库根目录配置的实例可在「执行实例与工作区 → 新建 Git 工作树」建立 `maoqiu/<实例 ID>` 独立工作分支及新实例，用于多 Bot 并行修改互不干扰。
- 在「Agent 设置」可将同一 Codex 实例切换为 `official`（官方 ChatGPT 登录）或 `native`（跟随本机原生配置）。重复应用同一有效配置会直接返回。存在旧原生绑定时须确认影响范围，工作台保留本地消息和来源，并提示通过替代话题继续。保存后，界面会等待本次新连接的握手登记。
- 在外接管理窗口修改 Codex 账号或供应商后，工作台会重新核对身份。只有空闲且无受影响绑定的实例才会自动接受变化。有绑定时在「Agent 设置」确认后重连。若外部修改后界面还未发现变化，可先点「测试连接」。
- Hermes 可在「执行实例与工作区」重新扫描。找到启动器后，可先验证 ACP 握手，再手动添加实例。使用独立 JSON 时在原文件管理实例。

快捷交互：工作台支持 `Ctrl+K` 打开快速切换与搜索面板（命令面板），`Ctrl+I` 切换右侧上下文面板；在窄屏设备下上下文面板与侧栏抽屉均支持遮罩点击与 `Esc` 收起。

## 项目、话题、小毛球和模型

1. **三类 Bot 入口**：侧栏清晰分为「毛球」「小毛球」「Agent 毛球」。点击「毛球」打开固定主聊；点击「新建小毛球」可手动创建内部子 Bot，或在「主 Bot 管理预授权」中按配额/模型/工具/项目范围授权毛球自主创建、配置、暂停或归档小毛球（超出预授权或未开预授权的操作仍需审批；归档前不直接删，永久删除仅清元状态，清理缓存/记忆须单独确认且保留独立交付物）。
2. **模型与独立运行**：每个小毛球可选择「继承主聊模型」（动态随主聊切换）或「显式指定外部模型」。指定模型停用/删除或不支持工具时不会静默回退，而是显式报错并阻断。每个小毛球支持独立直聊、隔离工作记忆（`bot_memories`，拒存敏感凭据）、多步工具循环、按需工具目录发现（`tool_catalog_search` / `tool_schema_read`，仅暴露获准工具）以及有界并行调度（单会话串行、不阻塞主聊）。
3. **项目规范、小组协作与交付**：在「毛球之家」项目中可维护权威共享规范（`project_specs`，带版本修订；更新后自动标记旧任务缓存失效并在派发外部 Agent 时携带规范摘要与原文）、组建项目小组、配置有向无环任务依赖与结构化 Bot 内部消息（带跳数/去重/限流防护；用户直接修改小毛球任务会自动向毛球发出 `user_override` 通知）。支持生成并回读核验真实 Markdown、DOCX、PDF（含中文）和 XLSX 交付物（受乐观锁与授权路径约束）。
4. 在「毛球之家」创建项目，选择「绑定工作区」，核对执行实例、profile 与工作目录（API 工作 Bot 不挂载本机工作区目录，固定采用明确选中的材料权限）。项目可绑定多个实例，每个实例保有独立会话与工作目录。
5. 在项目中打开毛球话题，发出委派，或直接创建小毛球、Codex、DSH、Hermes 或 API 工作 Bot 话题。点击任务卡可打开同一工作话题。
6. 在工作话题顶部选择下一轮模型，或点击「Bot 设置」配置名称、擅长描述、启用/直聊/委派开关与允许项目范围（Codex 支持在此按需查询官方额度窗口；DSH/Hermes 提示查看原生客户端并在监控统计任务用量）。
7. 项目实例绑定默认仅收到本轮消息及明确选中的材料；开启工作区资料访问后可授予只读、追加或管理权限（单次运行令牌最长 24 小时，撤销授权、解除绑定或运行终态即失效）。
8. 毛球之家时间线支持「查看记录」「查看出处」「接续此交接」及「带入工作话题」，记录正文与简报支持安全 Markdown 渲染。
9. 请求停止在有原生执行证据时发往原运行，待发指令可撤回，无法确认的提示保持「送达待核对」并可等待核对、查询原生回执或放弃。
10. 交付核对支持「执行结束」「成果已提交」与「验收通过」逐项审查，项目简报区分待核验条件、执行方自述证据与已验证内容。

点击毛球联系人打开固定主聊，侧聊可通过右键/「会话操作」执行「设为主聊」（需原主聊确认）。新话题草稿按 Bot 与项目范围独立保留（单附件上限 16 MiB，图片支持缩略预览），首次发送时原子创建。主聊顶部「设置」集中管理主聊模型、主聊人格（支持 `persona.md`）、记忆候选、事项提醒（`datetime-local` 含时区提交）、主聊工具权限、小毛球预授权策略与插件和 Skill。详细说明见 [会话与工作区指南](docs/sessions.md) 与 [第三阶段指南](docs/phase3.md)。

## 独立主聊、长期上下文与自动化

1. 在「主聊模型」可保留本机 Codex，或接入 OpenAI Chat Completions / Responses、Anthropic Messages、Gemini Interfaces（支持配置可选 `contextWindow`、连接测试、模型发现与能力测试，并可将外部模型直接注册为独立 API 工作 Bot）。
2. **上下文预算、压缩与混合召回**：主会话采用分层 Context Builder 与模型感知预算（透明区分厂商报告 token 与本地保守估算）；右侧上下文面板（`Ctrl+I`）展示预算占用、历史分段与召回来源，支持 `/compact` 手动压缩、索引重建、可选语义向量检索以及增量后台记忆整理（仅提议待用户核对的记忆候选，保留严格来源核验）。
3. **自动化中心与持续目标**：侧栏「自动化」聚合传统一次性提醒、自动计划（支持单次、周期 Cron、固定间隔、只读条件边沿与宿主事件触发，显式 IANA 时区与 DST 处理）以及持续目标（`Goal` / `Iteration` / `Watch` 三模式，含证据核验完成门控、跨上下文交接与预算上限）。计划与持续目标支持显式绑定执行 Bot（默认 `毛球`，或指定活跃的小毛球；持续目标还可关联项目小组）；当绑定小毛球暂停/归档/删除、模型失效或项目解绑时自动暂停并记录原因，不会静默改由其他 Bot 执行。后台自动轮次以系统主体在独立话题执行，与日常主聊并行；定时触发与持续推进需要工作台宿主保持运行，重启后按错过策略处理。
4. 工具调用经由原生函数调用或结构化决策提交后由本地宿主逐一核验；未在「主聊工具权限」豁免的操作会弹出确认卡。
5. 「插件与 Skill」支持内置网页搜索/读取插件（[plugins/web/README.md](plugins/web/README.md)）、导入 Agent Skills、声明式业务 API 与经静态检查和摘要授权的可信 JS 扩展（支持工具、模型提供方及可选摘要器、Embedding、检索器、条件检查器与事件适配器，详见 [插件 SDK](plugins/README.md)）。

## MCP 与本机文档工具

在主聊打开「设置 → 插件与 Skill」，为 Playwright MCP、GitHub MCP 或 Context7 MCP 设置连接，测试并发现工具，勾选所需授权后启用。Playwright 使用隔离的浏览器会话和授权站点，GitHub 读取授权仓库，Context7 查询软件库文档。具体配置与 Bot 权限见 [扩展使用说明](plugins/README.md#mcp-服务)。

在同页打开「本机文档工具」检测和安装 MarkItDown、ripgrep、Pandoc。可在「项目交付物」预览、修改、恢复版本，或把授权的资料转换为独立交付物。Office 转 PDF 依赖 LibreOffice 和 MarkItDown，本轮只有缺依赖分支经过实测。见 [本机文档工具指南](plugins/document-tools/README.md)和 [多 Bot 收尾验收报告](docs/multibot-closeout-report.md)。

在「小毛球管理授权」选择允许的项目，开启自主创建和按已确认项目事实协调后，可直接请毛球分工。小毛球遇到约定范围内的阻塞时，毛球可以核对已有事实并续派。超授权操作和需要用户判断的验收会留待确认。

## 原生接入说明

- **Codex**：通过本机官方 CLI 与 stdio App Server 运行，支持目录按需读取、导入、原生文本历史、分支、归档、恢复与官方额度窗口查询。[Codex App Server](https://developers.openai.com/codex/app-server/)
- **DSH**：通过官方 `dsh --profile acp` 运行，按握手能力开放模型选择、会话目录、导入与续接。[DSH 会话配置说明](connector/DSH.md)
- **Hermes Agent**：通过官方 `hermes acp` 接入，核对工作区并支持会话目录与运行授权。[Hermes 接入说明](connector/HERMES.md)
- **API 工作 Bot**：复用本机配置的外部文本/视觉模型，强制非流式单次请求以回收完整 token 用量并支持在途取消。

## HTTP、SSE 和备份

所有者访问令牌位于数据目录的 `access.local.json`。项目资料、交接与空间 API 详见 [毛球之家公共 API](server/home/API.md)，会话与节点端点详见 [会话说明](docs/sessions.md)。

```powershell
# 创建停机完整备份（含连接器本地库与脱敏桌面连接器配置）
npm.cmd run backup -- save data backups\snapshot --offline --connector data\node-local --connector-config data\desktop-connector.json

# 恢复到全新目录后启动
npm.cmd run backup -- restore backups\snapshot restored-data
$env:MAOQIU_DATA = 'restored-data'
npm.cmd start
```

备份默认包含 `workbench.sqlite`、`persona.md`、`chat-models.json`、`chat-policy.json`、`context-settings.json`、附件与插件包，并通过 `--without-access` 控制是否剔除 `access.local.json`。传入 `--connector-config` 时仅保留安全的启动参数、工作树与 `CODEX_HOME`/`DSH_HOME`/`HERMES_HOME`/`HERMES_DATA_DIR_SUFFIX` 环境变量，自动剥离密钥环境变量。回退到旧版工作台时使用升级前的数据库备份。

第三方开源组件及许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
