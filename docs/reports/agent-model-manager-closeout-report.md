# Agent 模型管理器闭环修复与原生化收尾报告

> **仓库**：`E:\xiaomaoqiu`（分支 `main`）  
> **实际基线提交**：`df9dece`（前序相关提交：`ac64dc4` 原生内置实现、`0d735e6` v18 升级修复、`df9dece` 连接器目录读取与表单草稿保护）  
> **数据库版本**：SQLite Schema `PRAGMA user_version = 19`（平滑兼容 v17/v18 既有数据库升级）  
> **安全声明**：本报告不含任何 API Key、Token、`auth.json` 内容或用户私有任务数据。

---

## 1. 变更清单（基于 `df9dece`）

### 新增文件
- `test/agent-models-closeout.test.mjs` — R01–R09 专项全链路闭环集成测试（含真实 HTTP Server + WebSocket `connector/index.ts` + 可控 Codex App-Server fixture、故障注入、回滚隔离、目录隔离、DPAPI 与 WAL/空选迁移）
- `docs/reports/agent-model-manager-closeout-report.md` — 本收尾验收报告

### 删除文件（废弃 CC Switch 独立构建/补丁残留）
- `scripts/build-agent-manager.mjs`
- `vendor/cc-switch/maoqiu.patch`
- `vendor/cc-switch/README.md`
- `.gitattributes`（原仅用于 `maoqiu.patch` 的 CRLF 属性）
- 说明：保留 `vendor/cc-switch/LICENSE` 作为上游归属许可声明（见 `THIRD_PARTY_NOTICES.md`）。

### 修改文件（28 处）
- **数据库与迁移**：`server/db/nextgen.ts`、`server/db/index.ts`
- **原生 Agent 模型管理核心**：`server/agent-models/store.ts`、`server/agent-models/native-config.ts`、`server/agent-models/resolver.ts`、`server/agent-models/migration.ts`、`server/agent-models/index.ts`
- **服务端装配、节点与任务派发**：`server/index.ts`、`server/api/nodes.ts`、`server/tasks/index.ts`、`server/chat/tools/workbench.ts`、`server/chat/tools/shared.ts`
- **连接器与协议契约**：`contracts/node.ts`、`contracts/desktop-ipc.d.ts`、`connector/index.ts`、`connector/adapters/codex.ts`
- **桌面宿主与只读历史兼容层**：`desktop/agent-manager.cjs`、`desktop/main.cjs`、`desktop/preload.cjs`、`desktop/ipc-schemas.cjs`
- **前端界面**：`web-demo/agent-management.js`、`web-demo/chat.js`
- **测试更新**：`test/agent-manager.test.mjs`、`test/agent-models.test.mjs`、`test/goal-engine.test.mjs`、`test/multibot-lifecycle.test.mjs`、`test/upgrade.test.mjs`、`test/v16-document-tools.test.mjs`

---

## 2. R01–R09 逐项收尾矩阵

| 编号 | 核心要求 | 状态 | 关键实现路径与验证证据 |
| :--- | :--- | :--- | :--- |
| **R01** | 单一配置真源与真实执行路由（已应用与未应用严格隔离、`providerId` 真实路由拒绝误路由、识别历史 `codex-native`、单次覆盖消费后恢复基线） | **FIXED** | `server/db/nextgen.ts`（v19：`appliedBindingJson` / `pendingIntentJson` / `isolatedReason`、`thread_models` 基线恢复列）；`server/agent-models/store.ts`（内置 `codex-native`）；`server/agent-models/resolver.ts`（`resolveAndValidateDispatch` 单一权威裁决、区分 `savedIntent` / `appliedBinding` / `activeProviderId`、冲突推荐已就绪实例）；`server/tasks/index.ts`（`modelView` 仅读 `appliedBindingJson`，`nextModel` 调用 `resolveAndValidateDispatch`、显式 `scope='run'` 消费后置 `restoreBaselineNext=1` 并与旧会话 `session_current` 兼容）；`contracts/node.ts` + `server/api/nodes.ts` + `connector/adapters/codex.ts`（透传并核对 `expectedProviderKey`）。<br>**证据**：`test/agent-models-closeout.test.mjs` 测试 1、测试 3；`test/workbench.test.mjs` 全绿。 |
| **R02** | 三类原生配置与凭据真正可应用（Codex 局部 TOML 保留自定义字段/子表并区分 `api_key`/`env_key`/`official`/`native`；DSH/Hermes 非原生自定义写入与远端/只读配置诚实 409 拒绝） | **FIXED** | `server/agent-models/native-config.ts`（`applyCodexNativeConfig` 精准更新 `[model_providers.<key>]` 内键值并保留原注释/子表/自定义字段、支持可选 `http_headers`、`env_key` 模式绝不写 `auth.json`、`api_key` 模式保留 ChatGPT 令牌）；`server/agent-models/index.ts`（DSH/Hermes 自定义非原生写入、远端节点、只读 `desktop-connector.json` 明确返回 409，绝不标记为已应用）。<br>**证据**：`test/agent-models.test.mjs` 测试 3；`test/agent-models-closeout.test.mjs` 测试 1、测试 2。 |
| **R03** | 局部安全应用事务、并发锁、崩溃恢复、完整回滚、隔离与 `pending_apply` 自动触发及会话身份守卫 | **FIXED** | `server/agent-models/index.ts`（同配置作用域互斥锁 `inFlightApplyLocks`、`pauseInstanceDispatch` 暂停派发、崩溃恢复日志 `<dataDir>/agent-apply-recovery.json` + `.agent-apply-backups/`、启动自动恢复 `recoverInterruptedAgentApply`、全量协同回滚及部分回滚失败写 `isolatedReason` 隔离禁止派发、共享目录 `affectedInstances` 一致性、`processPendingAppliesForInstance`）；`server/index.ts`（启动执行中断恢复、终态事件触发 `pending_apply` 自动应用）；`connector/index.ts` + `server/api/nodes.ts`（`allowScopeChange` 守卫防止非预期身份漂移）；`desktop/main.cjs`（`syncInstanceMode` 返回 `previousMode` 且非可编辑配置显式报错）。<br>**证据**：`test/agent-models-closeout.test.mjs` 测试 1、测试 2；`test/agent-models.test.mjs` 测试 3。 |
| **R04** | 真实推理探测闭环（装配 `runInferenceProbe`，仅目标与实际回执一致才可置 `verified`） | **FIXED** | `server/index.ts`（装配真实 `runInferenceProbe`：创建隔离探测线程、经 `sendInput` + `nodes.flush()` 发送最小真实探测轮次、最长等待 30s 终态、超时主动发送 `cancel` 并归档探测线程）；`server/agent-models/index.ts`（`testAgentInstance` 拒绝测试未应用的供应商 `PROVIDER_NOT_APPLIED`，仅 `kind='inference'` 且结果精确匹配目标实例/供应商/模型后才允许写入 `verified`）。<br>**证据**：`test/agent-models-closeout.test.mjs` 测试 1 经真实 HTTP Server + WebSocket Connector + Codex Fixture 完成端到端推理探测并验证 `applyState === 'verified'`。 |
| **R05** | 毛球 `agent_model_manage` 与 `task_delegate` 契约闭环（无 `threadId` 诚实返回 `persisted: false` + `nextTaskParams`、跨项目 `threadId` 拦截、共享目录影响范围校验、仅 `providerId` 的 `discover` 适配器授权校验） | **FIXED** | `server/agent-models/index.ts`（`selectThreadOrRunModel` 在无 `threadId` 时诚实返回 `persisted: false` 与可直接传入 `task_delegate` 的 `nextTaskParams`）；`server/chat/tools/workbench.ts`（校验 `threadId` 所属项目禁止跨项目读取/修改、`apply`/`update_defaults`/`rollback` 校验共享配置目录 `affectedInstances` 均在授权集合内、无 `instanceId` 仅 `providerId` 的 `discover` 校验供应商 `adapterKey` 在授权范围内、移除废弃 `open_agent_manager`）。<br>**证据**：`test/agent-models.test.mjs` 测试 7；`test/agent-models-closeout.test.mjs` 测试 3。 |
| **R06** | 模型目录隔离、回执真实性与界面诚实展示（禁止跨供应商污染、只读发现不重载、HTTP 禁止重定向与 2 MiB 上限、`turn/start` 晚到 ack 不覆盖 `model/rerouted`、`confirmed` 区分请求接受与终端/路由证据） | **FIXED** | `server/agent-models/resolver.ts`（仅当 `resolvedProviderId === activeProviderId` 时附加实例实时 `liveModels`，并按 `configVersion`/`runtimeScopeId` 新鲜度计算 `confirmed`）；`server/agent-models/index.ts`（`discoverAgentModels` 只读、不触发实例重载、HTTP `redirect: 'error'`、2 MiB 响应上限、错误脱敏）；`connector/adapters/codex.ts`（`turn/start` 响应发 `confirmed: false` 且若已收到 `model/rerouted` 则不覆盖，在 `model/rerouted` 和 `turn/completed` 时发 `confirmed: true`）；`web-demo/agent-management.js`（增加「测推理」按钮、按本机真实存储能力显示凭据保护文案、明确区分已保存意图/已生效配置/隔离原因）。<br>**证据**：`test/agent-models-closeout.test.mjs` 测试 1、测试 3；`e2e/desktop-flows.spec.mjs` 全部通过。 |
| **R07** | 凭据真实安全保护与环境变量黑名单（Windows DPAPI 加密保护 + 诚实降级声明、启动平滑迁移旧明文、敏感字段变更清空旧凭据、严格禁止读取工作台内部环境变量） | **FIXED** | `server/agent-models/store.ts`（Windows 下通过 stdin 管道调用 `System.Security.Cryptography.ProtectedData` CurrentUser DPAPI 保护凭据，不可用时显式降级为 `local_file_restricted` 并在 API/UI 诚实声明；`migratePlaintextCredentials` 在 `server/index.ts` 启动时自动迁移既有明文凭据；切换协议/`authMode`/源站 origin 自动失效旧凭据；`validateEnvKeyName` 拦截 `OWNER_TOKEN`/`NODE_TOKEN`/`MAOQIU_*`/`ELECTRON_*` 等内部变量）。<br>**证据**：`test/agent-models-closeout.test.mjs` 测试 3 在本机 Windows 实测验证 `mode === 'windows_dpapi'`、密文无明文且成功迁移旧明文。 |
| **R08** | CC Switch 完整平滑迁移与残余清理（WAL 一致性备份、`selectedFingerprints: []` 零导入、MCP/Skills/Prompts 安全停用归档至 `agent_legacy_imports`、彻底清理独立构建脚本/补丁/死 IPC） | **FIXED** | `server/agent-models/migration.ts`（优先 SQLite `VACUUM INTO` 一致性备份并兼容 `.db`/`-wal`/`-shm` 拷贝回退；修复 `selectedFingerprints: []` 返回 0 导入；MCP/Skills/Prompts 元数据脱敏导入 `agent_legacy_imports` 且默认 `enabled: false`）；`server/index.ts`（新增 `GET /api/v1/agent-models/legacy-imports`）；`web-demo/agent-management.js`（Tab 4 展示已归档历史 MCP/Skills/提示词）；删除 `scripts/build-agent-manager.mjs`、`vendor/cc-switch/maoqiu.patch`、`vendor/cc-switch/README.md`、`.gitattributes`；重写 `desktop/agent-manager.cjs` 为纯只读兼容模块；移除死通道 `agent-manager:status`/`agent-manager:open` 与 `open_agent_manager`。<br>**证据**：`test/agent-manager.test.mjs`、`test/agent-models.test.mjs` 测试 8、`test/agent-models-closeout.test.mjs` 测试 3、`git grep` 审计。 |
| **R09** | 全链路自动化验收、桌面发行包校验与实机原生供应商验收 | **PARTIAL**（自动化与桌面发行包 **FIXED**；真实第三方付费供应商实机短推理 **NOT RUN**） | 自动化静态检查、213 项单元/集成测试（含真实 Server + WS Connector + Fixture 全链路）、30 项 Playwright E2E、Windows 桌面打包及独立中文隔离路径烟测全部通过；因未授权动用用户个人真实外部付费额度/在线供应商账号，真实外部供应商在线短推理未在自动化中代跑（见第 4 节实机核对矩阵与最小人工验证步骤）。 |

---

## 3. 实际执行的验证命令与结果

| 检查项 | 实际执行命令 | 退出码 | 实测结果 |
| :--- | :--- | :---: | :--- |
| TypeScript / JS 类型检查 | `npm.cmd run check` | `0` | 0 错误（`tsc --noEmit` 与 `tsc -p tsconfig.js.json --noEmit` 均通过） |
| 未使用声明检查 | `npm.cmd run check:unused` | `0` | 通过（87 个 JS/CJS/MJS 文件 + TS 源码） |
| 代码格式检查 | `npm.cmd run format:check` | `0` | 所有受管文件均符合 Prettier 规范 |
| 全量单元与集成测试 | `npm.cmd test` | `0` | **213 passed, 0 failed, 1 skipped**（共 214 项；跳过项为 `test/connector-recovery.test.mjs` 中仅 POSIX 适用的 `RPC 真实 EPIPE 会终止忽略 SIGTERM 的 Agent 及仍在执行的后代进程`） |
| 全量 Playwright E2E 测试 | `npm.cmd run test:e2e` | `0` | **30 passed, 0 failed**（18.1s，含桌面原生 Agent 设置与浏览器模式测试） |
| Git 差异空白检查 | `git diff --check` | `0` | 0 告警 |
| Windows 桌面应用打包 | `npm.cmd run package:desktop` | `0` | 生成 `E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`，自动归档旧包至 `E:\xiaomaoqiu\backups\desktop-packages\Xiaomaoqiu-win32-x64-20261203-225318` |
| 发行包结构核验 | 检查 `dist/` 与 `resources/` | `0` | `dist/` 仅含 `Xiaomaoqiu-win32-x64`；`resources/agent-manager` 不存在（`False`）；`resources/app/server/agent-models/index.ts` 与 `web-demo/agent-management.js` 均存在（`True`） |
| 桌面发行包独立隔离启动烟测 | `node scripts/smoke-closeout-desktop.mjs` | `0` | 通过：独立中文目录启动封装 EXE、验证 `app.isPackaged === true`、无页面报错、子 Bot 与交付物及 Playwright MCP 均正常、退出码 `0`（已清理临时目录） |

---

## 4. Fixture 自动化验证 vs 真实原生 CLI / 供应商验证矩阵

本报告严格区分**受控可控 Fixture 自动化证据**与**本机真实原生 CLI / 在线外部供应商实机验证**：

| 验证对象 | 受控 Fixture / 自动化集成测试 | 本机环境探测 | 真实在线外部供应商实机推理 | 诚实状态与最小补测步骤 |
| :--- | :--- | :--- | :--- | :--- |
| **Codex App-Server（双供应商 A/B 同名模型、未应用不生效、单实例热重载、真实推理探测、一次性覆盖基线恢复、`model/rerouted` 晚到 ack 顺序）** | **PASS**（`test/agent-models-closeout.test.mjs` 穿越真实 `startServer` + 真实 WebSocket `connector/index.ts` + 真实 `Codex` 适配器 + 可控 `app-server` Node fixture） | 本机 PowerShell `PATH` 未直接暴露 `codex`（日用通过桌面配置调用） | **NOT RUN**（未动用用户个人官方 ChatGPT 或第三方中转真实凭据/额度） | 启动新版 `Xiaomaoqiu.exe` → 设置 → 外接 Agent 模型管理 → 分别在官方/第三方 Codex 实例点击「测推理」并在主聊让毛球按指定模型/effort 委派短任务核对。 |
| **DSH ACP（JSON 元组 wire ID、推理强度、非原生写入 409 拒绝）** | **PASS**（`test/agent-models.test.mjs`、`test/agent-models-closeout.test.mjs`、`test/workbench.test.mjs`） | 已探测到本机 `D:\DeepSeekHarness\resources\runtime\cli\bin\dsh.cmd --version` 为 `0.2.2-rc.5` | **NOT RUN**（未动用用户日用 profile 付费推理） | 在新版桌面应用打开 DSH 工作话题，核对模型下拉 JSON 元组及切换后短回复。 |
| **Hermes ACP（无推理强度声明显式拒绝、非原生写入 409 拒绝）** | **PASS**（`test/agent-models.test.mjs`、`test/agent-models-closeout.test.mjs`、`test/hermes.test.mjs`） | 路径 `F:\C_Relocate\hermes\bin\hermes.exe` 存在（未在本次测试中拉起其在线推理） | **NOT RUN**（未动用用户日用 Hermes 凭据/额度） | 在新版桌面应用对 Hermes 实例点击「测握手」/「测推理」确认 ACP 会话响应。 |
| **Windows DPAPI 凭据加密与明文迁移** | **PASS（真实本机 Windows API）** | Windows CurrentUser `ProtectedData` 实测可用 | N/A | 已在 `test/agent-models-closeout.test.mjs` 中直接调用本机真实 Windows DPAPI 加密/解密与明文迁移并全部通过。 |
| **Windows 桌面发行包（无 `agent-manager.exe`）** | **PASS（真实封装 EXE 启动）** | `dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe` 实测启动 | **PARTIAL**（独立隔离目录烟测通过；用户日常 `data/` 启动及真实在线模型调用待用户实机打开确认） | 直接双击运行 `E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`，检查原有 3 个本地实例正常上线且无需任何 `agent-manager.exe`。 |

---

## 5. 历史 CC Switch 数据迁移说明

- **备份机制**：导入前优先使用 SQLite `VACUUM INTO` 对每个可读 `cc-switch.db` 生成包含 WAL 事务的一致性单文件快照至 `<dataDir>/backups/cc-switch-migration-<timestamp>/`；若环境不支持 `VACUUM INTO` 则回退为同步复制 `.db` + `-wal` + `-shm`。
- **供应商导入与去重**：按标准化 fingerprint 去重，重复导入幂等；同名但配置不同时不覆盖现有供应商，而是以 `名称 (迁移)` 新建；保留原停用状态；`selectedFingerprints: []` 严格导入 `0` 条。
- **历史 MCP / Skills / 提示词**：脱敏元数据（自动剔除含 `key`/`token`/`secret`/`password`/`authorization` 字段的敏感项）归档至 SQLite 表 `agent_legacy_imports`，默认 `enabled = 0`（不自动执行、不混入毛球宿主插件权限域），可在「设置 → 诊断与迁移」面板与 `GET /api/v1/agent-models/legacy-imports` 查看。
- **无法自动迁移项**：CC Switch 私有窗口布局/UI 状态、已损坏的 SQLite 数据库（仅在预览诊断中提示而不崩溃）、以及依赖第三方私有二进制运行的未受管外部进程配置。

---

## 6. 剩余 CC Switch 引用审计（`git grep` 核对）

执行全仓检索后，剩余引用全部属于**明确保留的合法边界**，不再存在任何独立二进制构建、打包或运行时启动依赖：

1. **历史数据只读迁移与归档**：`server/agent-models/migration.ts`、`server/agent-models/index.ts`、`web-demo/agent-management.js`（仅扫描/备份/迁移历史 `cc-switch.db`）。
2. **历史 DSH 用量只读兼容**：`desktop/agent-manager.cjs`（已重构为纯只读路径与摘要查询，无进程启动能力）、`desktop/main.cjs` / `desktop/preload.cjs` / `desktop/ipc-schemas.cjs` 中保留的监控通道 `agent-manager:monitor` 与 `agent-manager:quota`。
3. **官方 Codex 环境变量防冲突注释**：`contracts/codex-local.ts` 第 1 行说明注释。
4. **第三方许可证与历史归属文档**：`vendor/cc-switch/LICENSE`、`THIRD_PARTY_NOTICES.md`、`README.md`、`AGENTS.md`、`docs/README.md` 及历史阶段交付报告（`docs/reports/v17-runtime-delivery-report.md`、`docs/stability-closeout-report.md`、`docs/context-automation-goals-report.md`、`docs/multibot-upgrade-report.md`、`docs/v18-autonomous-guide.md`）。
5. **回归测试**：`test/agent-manager.test.mjs`、`test/agent-models.test.mjs`、`test/audit-regressions.test.mjs`、`test/security-hardening.test.mjs`、`e2e/desktop-flows.spec.mjs`。

---

## 7. 桌面发行包路径、备份与回滚步骤

- **最新完整发行包**：`E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`
- **本次打包自动归档的上一版完整包**：`E:\xiaomaoqiu\backups\desktop-packages\Xiaomaoqiu-win32-x64-20261203-225318`
- **回滚恢复步骤**（若需退回上一发行包）：
  1. 正常退出正在运行的 `Xiaomaoqiu.exe`；
  2. 将 `E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64` 移出或重命名备份；
  3. 将 `E:\xiaomaoqiu\backups\desktop-packages\Xiaomaoqiu-win32-x64-20261203-225318` 复制回 `E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64`。
  4. 注：若数据库已升级至 v19，新增列与 `agent_legacy_imports` 表均向后兼容（未删除或破坏旧表结构），但旧版代码可能无法写入 v19 新增字段；如需彻底回退数据库，请同时恢复升级前的 `data/workbench.sqlite` 备份。

---

## 8. 尚存限制与后续建议

1. **DSH / Hermes 第三方非原生配置落盘**：当前仅 Codex 原生 TOML 支持完整的局部安全应用与回滚；DSH（profile/patch）与 Hermes（ACP 配置）仍保持原生托管，非原生自定义供应商尝试应用会明确返回 409 拒绝（不伪造已生效）。后续如需扩展 DSH/Hermes 私有写入格式，需先针对各自真实 CLI 版本补充官方配置 schema 与回滚测试。
2. **真实在线外部供应商短推理验收（F2）**：本次未擅自消耗用户真实在线付费账号/额度；建议启动新版 `Xiaomaoqiu.exe` 后，在「外接 Agent 模型管理」中分别对已登录的 Codex / DSH / Hermes 实例点击「测推理」确认端到端真实返回。
3. **本机日常数据库平滑升级**：尚未在本次测试中直接打开生产目录 `E:\xiaomaoqiu\data\workbench.sqlite`（保护日用数据）；v17→v19 迁移已由自动化测试覆盖，建议首次启动新版前按习惯留一份 `data/workbench.sqlite` 副本。

---

## 9. 最终收尾补充记录（基于 `33ef327`）

围绕审查反馈的 8 项收尾目标完成了二次深度修复与验证：

1. **回滚逻辑与优先级清晰化**：重写 `server/agent-models/index.ts` 中 `rollbackInstanceBinding` 的目标选择（消除混合运算符歧义），明确区分「未应用/失败草稿回退到 `appliedBinding`」与「已应用状态（A → B）回滚到 `previousBinding`（A）」，且在回滚成功前不提前清除 `isolatedReason`；同步更新前端回滚按钮可见条件。
2. **并发独立恢复日志与损坏日志隔离**：将单文件 `agent-apply-recovery.json` 升级为按事务隔离的 `.agent-apply-journals/<journalId>.json`（保留旧单文件启动兼容），并发应用不同实例/配置目录互不覆盖或误删；`recoverInterruptedAgentApply` 遇到损坏 JSON 时归档至 `corrupt-*.bak` 并隔离受影响/在途实例；共享目录多实例 DB 写入与失败标记统一纳入 SQLite `transaction(db, ...)`；文件备份先于任何写入落盘，中途异常亦按磁盘备份字节级校验回滚。
3. **DSH 与 Hermes 真实自定义供应商原生应用**：基于本机实装版本协议（DSH `0.2.2-rc.5` Cordis `profiles/<profile>/cordis.patch.yml` + `.credentials.yaml`；Hermes `config.yaml` `providers`/`model` + `.env`），在 `server/agent-models/native-config.ts` 与 `server/agent-models/index.ts` 实现无损局部写入与回滚（保留既有供应商、DeepSeek 账号记录、注释与其他配置段，且 `env_key` 模式绝不改动凭据文件）。
4. **毛球自主选型与低摩擦调度**：`agent_model_manage` 新增 `action: 'route'`（无需额外确认），优先命中已就绪空闲实例，无命中时在授权范围内安全局部切换空闲实例并避开运行中任务；`task_delegate` 支持省略 `instanceId` 按 `providerId`/`adapterKey` 自动择优派发；取消对 Codex 自定义模型与 `ultra`/`minimal` 等合法推理强度的不合理硬拦截。
5. **严格三阶段生效确认（杜绝假确认）**：在 `contracts/node.ts`、`connector/adapters/codex.ts`、`connector/adapters/acp.ts`、`server/tasks/index.ts`、`server/agent-models/resolver.ts`、`server/index.ts` 中独立追踪 `stage`（`requested`/`accepted`/`confirmed`/`rerouted`）、`modelConfirmed` 与 `effortConfirmed`，绝不因 `turn/completed` 或旧探测记录伪造未回传的模型/推理强度确认。
6. **历史 MCP / Skills / 提示词安全复用**：新增 `reuseLegacyImport`、`POST /api/v1/agent-models/legacy-imports/:id/reuse` 及 Tab 4 操作按钮，支持将历史提示词/Skill 导出为脱敏 Markdown、将历史 MCP 脱敏写入 Codex/Hermes 原生配置或启停归档。

### 最新验证与发行产物（基于 `33ef327` + 本轮 14 个文件改动）
- `npm.cmd run check`：通过（0 错误）
- `npm.cmd run check:unused`：通过（86 个 JS/CJS/MJS 文件 + TS 源码）
- `npm.cmd run format:check`：通过
- `npm.cmd test`：**213 passed, 0 failed, 1 skipped**（1 项为 POSIX 专用 SIGTERM 测试）
- `npm.cmd run test:e2e`：**30 passed, 0 failed**（17.9s）
- `git diff --check`：通过（0 告警）
- `npm.cmd run package:desktop`：通过
  - 最新完整包：`E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`
  - 本轮自动归档旧包：`E:\xiaomaoqiu\backups\desktop-packages\Xiaomaoqiu-win32-x64-20261203-235040`
- `node scripts/smoke-closeout-desktop.mjs`：通过（独立中文路径启动封装 EXE，退出码 `0`）
- **未代跑项（诚实标注）**：仍未擅自消耗用户个人在线第三方供应商真实付费额度执行实机推理；请在启动新版 `Xiaomaoqiu.exe` 后按需对真实在线 Codex / DSH / Hermes 实例执行一次「测推理」确认。
