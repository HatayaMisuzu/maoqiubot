# 多 Bot 体系、协作与工具能力升级验收报告

- **升级基准**：`main` 分支 `1d6a33ec`（主库 `workbench.sqlite` v14）
- **升级结果**：主库演进至 **v15**，完成 A–G 全阶段后端、前端、测试与 Windows 桌面包构建验证
- **遵循执行规范**：`maoqiubot_multi_bot_execution.md`

---

## 1. 升级范围与核心设计

本次升级围绕「**用户向毛球描述目标 → 毛球在授权边界内管理/调度小毛球与 Agent 毛球 → 共享一致项目规范 → 协调异常与依赖 → 核验真实交付物并统一交付**」展开，同时完整保留用户直接对话、修改与停止的最高控制权。

### 1.1 三类 Bot 角色与向后兼容

| 角色 | 展示名称 | 标识 / 通道 | 定位 |
| --- | --- | --- | --- |
| 主 Bot | **毛球** | `id: 'main'`（固定主聊） | 唯一总控与协调者，负责理解目标、授权内管理小毛球、监督小组协作、核验交付 |
| 内部子 Bot | **小毛球** | `nodeId: '@subbot'`、`adapterKey: 'subbot'`、`id: 'sub-...'`、`botCategory: 'subbot'` | 工作台原生轻量独立子 Bot，拥有独立人设/职责/隔离记忆/共享项目规范/多步工具循环与绑定自动化 |
| 外部工作 Bot | **Agent 毛球** | Codex / DSH / Hermes 原生连接器实例与兼容 API 工作 Bot（`botCategory: 'api'`） | 保留既有连接器、原生会话目录、Git Worktree、本地工具权限与任务流转，零破坏兼容 |

### 1.2 主要新增与修改文件

- **数据库与迁移**：
  - `server/db/multibot.ts` & `server/db/index.ts`：新增 **Migration v15**，建立 `subbots`、`bot_teams`、`bot_team_members`、`project_specs`、`project_spec_revisions`、`bot_memories`、`bot_memory_revisions`、`task_dependencies`、`bot_messages`、`deliverables` 共 10 张新表，并为 `tasks`、`automation_schedules`、`goals` 添加可空/向后兼容列（旧自动化与目标默认 `executorBotId = 'main'`）。
- **统一主体与授权**：
  - `server/chat/principal.ts`：`ExecutionPrincipal`（`main_user` / `system_main` / `subbot` / `subbot_system`）与 `SubbotPermissions` 权限收紧模型。
  - `server/chat/approval.ts`：`chat-policy.json -> subbotManagement` 主 Bot 预授权管理策略（配额、生命周期动作、允许模型/工具/项目上限）。
- **子 Bot 生命周期与运行时**：
  - `server/subbots/index.ts`：小毛球 CRUD、`active / paused / archived / deleted` 状态机、先归档后删除（Tombstone）与独立 `purge_data`（默认保留独立交付物）、继承/显式模型解析（停用/删除直接 409 阻断而不静默回退）、范围与权限校验、状态变化自动暂停关联计划与持续目标。
  - `server/chat/subbot-runtime.ts`：独立多步工具循环运行时，支持有界并行调度、同会话串行、不阻塞主聊、在途权限/状态快照与即时撤权、重启时准确区分 `queued` / `working` / `uncertain`（不重复触发结果不明的有副作用操作）。
- **共享规范、隔离记忆与小组监督**：
  - `server/subbots/specs.ts`：项目权威共享规范及修订历史、Token 预算守卫、更新时自动使相关旧会话摘要失效并标记旧任务 `specOutdated`；派发外部 Agent 时同时写入 `specSnapshot` 与 `commands.payload` 中的 `authoritativeSpecs` 证据。
  - `server/subbots/memories.ts`：按 `botId + scope(personal/project)` 严格隔离的工作记忆及修订记录，内置凭据/密钥拦截。
  - `server/subbots/teams.ts`：项目小组、有向无环任务依赖（拒环与跨项目依赖）、结构化 `bot_messages`（跳数 `depth <= 6`、去重、限流防护、选择性唤醒）、用户直接干预时自动向毛球发 `user_override` 通知、毛球监督总览 `GET /supervision`。
- **工具目录、数据处理与真实交付物**：
  - `server/chat/tools.ts` & `server/chat/data-tools.ts`：按需工具目录发现 `tool_catalog_search` / `tool_schema_read`（严格过滤未授权工具），新增 `local_files_search`、`local_files_edit`、`data_process`（支持内联数据与授权目录文件），增强 `plugins/web` 批量搜索与来源追溯。
  - `server/deliverables/index.ts`：真实生成并结构回读核验 **Markdown / DOCX（OOXML）/ PDF（PDF 1.4 + `STSong-Light` UTF-16BE 中文 CIDFont）/ XLSX（OOXML）**，支持乐观锁（`expectedVersion`）、原子写入、路径越权拦截（403）与 HTTP 下载。
  - `contracts/plugin.ts` & `server/plugins/{manifest,host}.ts`：新增 P2 `mcp.bridge` 权限契约与清单校验入口（不伪造内置 MCP 服务）。
- **自动化、持续目标与 HTTP 路由**：
  - `server/automation/index.ts`、`server/goals/index.ts`、`server/chat/system-turn.ts`、`server/api/routes.ts`、`server/tasks/index.ts`、`server/tasks/bots.ts`、`server/context/*.ts`、`server/home/index.ts`。
- **前端界面 (`web-demo/`)**：
  - 新增 `web-demo/subbots.js`，更新 `web-demo/{lib,sidebar,app,chat,home,automation,inspector,command-palette}.js` 与 `web-demo/workspace.css`：侧栏三分区（`毛球` / `小毛球` / `Agent 毛球`）、小毛球创建/编辑/状态控制/影响预览/清理弹窗、主 Bot 预授权管理、隔离工作记忆管理、项目权威规范与修订历史、项目小组与监督视图、交付物生成/核验/下载、自动化/持续目标执行 Bot 与小组选择器。

---

## 2. 使用方式与权限机制

### 2.1 小毛球全生命周期操作

1. **创建与配置**：
   - **手动入口**：在侧栏「小毛球」区点击「新建小毛球」，配置名称、职责、人设提示词、模型模式（继承主聊或显式指定外部模型）、工作范围（个人/指定项目）、工具白名单、并发与记忆权限。
   - **毛球自主创建**：用户在主聊设置「主 Bot 管理预授权」中开启权限并设置配额/允许动作/模型与权限上限后，用户只需在主聊描述目标，毛球可在边界内自动创建、调整或暂停小毛球；未预授权或超边界动作仍触发审批卡片，绝不绕过策略。
2. **直聊、组队与共享项目规范**：
   - 侧栏点击任意小毛球即可直接对话（独立 `threads`，`kind = 'side'`），对话历史与工作记忆与其他 Bot 及主聊完全隔离。
   - 在「毛球之家」项目中维护「权威规范」，所有参与该项目的毛球、小毛球及派发出去的 Agent 毛球均按当前权威版本执行；规范修改后自动提醒过时任务并刷新新轮次上下文。
   - 在项目页组建「小组」、关联有向无环任务依赖、发送结构化 Bot 消息并由毛球监督整体进度与阻塞项；用户直接修改某个小毛球的任务时，毛球自动收到 `user_override` 通知。
3. **自动化与持续目标**：
   - 创建自动计划或持续目标时可直接指定 `executorBotId`（默认 `毛球`，可选活跃小毛球；持续目标还可指定 `teamId`）。
   - 当绑定的小毛球被暂停、归档、删除、所选模型失效或解绑项目时，关联计划与持续目标会自动暂停并记录 `pausedReason`，禁止悄悄切回 `毛球` 或其他 Bot。
4. **归档、删除与数据清理**：
   - 删除小毛球前必须先归档并查看受影响资源（`GET /subbots/:id/impact`：话题数、活跃任务、记忆数、交付物数、绑定计划与目标）且传 `confirm: true`。
   - `delete` 仅标记 Tombstone 阻止后续执行；`purge_data` 需二次确认（`confirm: true`）才清理本地聊天缓存或工作记忆，**且始终保留独立项目交付物**。

### 2.2 授权、即时撤权与交付核验

- 所有工具执行前统一构造并校验 `ExecutionPrincipal`，小毛球永不可突破全局策略与自身权限边界，也不可伪造主体。
- 小毛球单轮执行开始时记录权限/状态版本号；若用户在运行中途暂停/归档小毛球或撤销目录/工具权限，运行时在下一工具步前立即中止执行并保留真实中断状态。
- 交付物生成后自动执行格式与内容回读核验（如 DOCX `word/document.xml`、XLSX `xl/worksheets/sheet1.xml` + `xl/sharedStrings.xml`、PDF 对象头与文本流、Markdown 正文与长度），并在交付记录中保存 `verification` 证据，区分执行方自述与工作台独立校验结果。

---

## 3. 测试与实测验收结果

> 以下数据均来自本次在 Windows 环境（Node.js 22+）的真实命令执行结果，**明确区分本机 HTTP/Provider Fixture 测试与实网外部模型烟测**。

### 3.1 自动化检查、单元/集成与 E2E 测试（最终全量回归）

| 命令 | 退出码 | 结果摘要 | 说明 |
| --- | --- | --- | --- |
| `npm.cmd run check` | `0` | TypeScript (`tsc --noEmit`) 0 错 | 含全部新增与修改 TS 文件 |
| `npm.cmd run check:unused` | `0` | 65 个 JS/CJS/MJS 与全部 TS 源码无未用导出/死代码 | 全仓静态检查 |
| `npm.cmd test` | `0` | **145 tests：144 pass，0 fail，1 skip** | 1 个 skip 为既有 Windows 跳过 POSIX 权限用例；新增 4 组多 Bot 专项集成测试全通过 |
| `npm.cmd run test:e2e` | `0` | **36 passed，0 failed** | 含新增 `e2e/multibot.spec.mjs` 全流程与既有 35 条 E2E 回归，零控制台/页面报错 |
| `git diff --check` | `0` | 无尾随空白或冲突标记 | 干净通过 |

#### 新增多 Bot 专项测试覆盖 14 项必测场景

- `test/multibot-lifecycle.test.mjs`：v14→v15 真实老库迁移与备份/恢复往返、重复启动幂等；手动与毛球预授权/审批创建、超授权拦截；暂停/恢复/归档/影响预览/删除/数据清理且保留交付物。
- `test/multibot-runtime.test.mjs`：继承动态切换与显式模型覆盖、停用模型 409 拒绝且不静默回退、纯文本模型如实报错；多步工具循环、`data_process` / `local_files_edit`、禁用工具与路径穿越拦截；多小毛球有界并行且不阻塞主聊；在途即时撤权；重启恢复准确区分 `queued` / `working` / `uncertain`。
- `test/multibot-specs-teams.test.mjs`：项目共享规范一致读取、外部 Agent `specSnapshot` & `commands.payload` 版本与正文证据、规范更新使旧摘要失效并标记 `specOutdated`、超大规范显式阻断；工作记忆严格按 Bot/范围隔离与密钥拦截；小组、有向无环依赖、Peer 消息唤醒、跳数 `>6` 防死循环与去重、用户直改触发 `user_override` 通知及毛球监督总览。
- `test/multibot-automation-deliverables.test.mjs`：小毛球绑定单次/周期/条件/事件计划与小毛球+小组绑定持续目标、小毛球暂停或项目解绑自动暂停并阻断恢复；真实 Markdown / DOCX / PDF（含中文）/ XLSX 生成、回读核验、HTTP 下载、乐观锁 409、路径穿越 403；`tool_catalog_search` / `tool_schema_read` 严格隐藏未授权工具。
- `e2e/multibot.spec.mjs`：浏览器真实 E2E，完整跑通创建小毛球 → 配置预授权 → 直聊与工作记忆 → 项目共享规范与版本更新 → 小组协作 → 交付物生成与核验 → 绑定自动化 → 归档/影响预览/删除全流程。

### 3.2 桌面打包与隔离实启验证

- **前置检查**：仓库 `build/agent-manager/agent-manager.exe` 已就绪（当前环境未安装 Rust/`cargo`，复用现有 `build/agent-manager/` 产物）。
- **打包命令**：`npm.cmd run package:desktop`
  - **退出码**：`0`
  - **结果**：旧包自动归档至 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261201-225138`，新成品发布至 `dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`；`dist/` 目录仅含 `Xiaomaoqiu-win32-x64`。
- **成品实启烟测**：使用隔离临时 `MAOQIU_DATA` 与 `MAOQIU_DESKTOP_PROFILE` 直接启动 `dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`：
  - Electron 进程与内嵌 HTTP 服务端成功启动并监听本机 `127.0.0.1` 临时端口；
  - `workbench.sqlite` 自动初始化为 **`PRAGMA user_version = 15`**；
  - 实调 `/api/v1/threads/main`、`/api/v1/subbots`（`GET` 与 `POST` 创建小毛球并读回计数 `0 -> 1`）均返回成功；
  - 测毕干净结束进程树并清理临时目录。

### 3.3 实网外部模型 / 原生 CLI 烟测说明（诚实声明）

- 当前执行环境中未安装 `codex` CLI，也未配置可用的实网外部模型 API Key（`OPENAI*` / `ANTHROPIC*` / `GEMINI*` / `MAOQIU_MODEL_KEY_*` 均未激活）。
- 因此，**实网外部 Provider 与真实 Codex/DSH/Hermes 联机烟测未在本次环境中执行**；全部协议路径（原生 Function Calling、结构化兼容路径、多步循环、在途取消/撤权、外部 Agent `commands.payload` 派发）均通过本地真实 HTTP Mock Provider 与连接器集成测试完整验证。接入真实模型 Key 或本机 Codex/DSH/Hermes 后，可按第 5 节步骤立即复测实网链路。

---

## 4. 已知边界、未实现 P2 项与限制

1. **P2 `mcp.bridge` 边界**：已在 `contracts/plugin.ts`、`server/plugins/manifest.ts` 和 `server/plugins/host.ts` 中落地 `mcp.bridge` 权限声明与能力注册契约，但未内置第三方外部 MCP Server 进程或通用浏览器自动化插件，也不会以假工具冒充完整 MCP 支持。
2. **PDF 交付物编辑边界**：PDF 交付物支持从结构化内容/Markdown 生成含中文（`STSong-Light`）的真实 PDF 1.4 文件并做结构回读校验，不支持对任意外部 PDF 进行原位版式编辑（需编辑源内容后重新生成新版本）。
3. **后台执行宿主前提**：小毛球绑定的自动计划与持续目标依赖工作台宿主保持运行（关闭窗口收进托盘可继续执行；彻底退出后按现有错过策略与重启 `uncertain` 机制处理）。
4. **数据库向下不兼容**：升级至 v15 的 `workbench.sqlite` 不可再用旧版程序打开。

---

## 5. 备份、升级、回退与可复现验证命令

### 5.1 真实数据升级前停机备份与回退

```powershell
Set-Location E:\xiaomaoqiu
# 1. 先从系统托盘完全退出旧版工作台
# 2. 停机备份现有数据、连接器状态与脱敏配置
npm.cmd run backup -- save data backups\before-multibot-v15 --offline --connector data\node-local --connector-config data\desktop-connector.json

# 如需回退到备份版本，切回旧版程序并将数据恢复至全新目录：
npm.cmd run backup -- restore backups\before-multibot-v15 backups\restored-v14
$env:MAOQIU_DATA = 'E:\xiaomaoqiu\backups\restored-v14'
```

### 5.2 可复现全量验证命令

```powershell
Set-Location E:\xiaomaoqiu
npm.cmd run check
npm.cmd run check:unused
npm.cmd test
npm.cmd run test:e2e
npm.cmd run package:desktop
```
