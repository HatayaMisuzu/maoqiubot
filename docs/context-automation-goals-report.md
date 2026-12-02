# 小毛球工作台：上下文引擎、自动化调度与持续目标升级报告

> 下文基线和验证统计记录最初的 v12 升级。2026-11-30 针对审查基线 `73112e0` 的 F01–F05 后续修复、v13 验收字段、实际回归结果及未验证项见归档报告 [v12-followup-report.md](reports/v12-followup-report.md)。

## 1. 基线与版本信息

- **仓库目录**：`E:\xiaomaoqiu`（分支 `main`）
- **基线 HEAD**：`5a15e16620cc2b0c494182ca2b171b0e760071d6`
- **基线环境**：Windows x64，Node.js `v22.22.3`，npm `12.0.2`，SQLite 主库基线 `PRAGMA user_version = 11`（连接器本地库 `v2`）
- **基线测试结果（改动前）**：
  - `npm.cmd run check`：退出码 `0`
  - `npm.cmd test`：退出码 `0`（94/94 通过）
  - `npm.cmd run test:e2e`：退出码 `0`（26/26 通过）
- **升级后主库版本**：`PRAGMA user_version = 12`（新增表结构全部向下兼容旧库并支持幂等重复打开）

---

## 2. 实际实现范围（诚实分级）

### 已完成

1. **阶段 1：主会话上下文引擎与独立压缩管线**
   - 统一分层 Context Builder（L0 人格/规则与系统协议 → L1 活跃持续目标摘要、已确认项目/个人约束、活动任务简报 → L2 近期完整对话与工具回执截断摘要 → L3 结构化分段摘要 → L4 混合召回历史/记忆片段 → L5 可用工具 Schema 预算保护）。
   - 模型感知预算计算（支持在模型配置指定 `contextWindow`，无配置时降级为保守字符预算），透明区分厂商实际返回的 `reported` token 与本地中英/JSON 加权 `estimated` token，每次构建写入 `context_runs` 可观测表。
   - 独立后台压缩 Worker（`compactionWorker`）、结构化 `context_segments` 存储、软/硬阈值触发、上下文超限错误（`context_length_exceeded`）受控最多 1 次紧急压缩重试、以及主聊 `/compact` 命令入口。
   - 严格的来源与安全守卫：无真实来源消息支撑的 `user_explicit` / `constraint` 自动降级；过滤敏感凭据文本；会话 `reset` / `delete` / `purge` / `deleteMessage` 与毛球之家项目重置同步失效对应派生分段与索引。

2. **阶段 2：混合历史检索与后台记忆整理（Dreaming）**
   - 增量历史索引 `history_index_entries` + SQLite FTS5 `trigram` 虚拟表 `history_fts`（内置短 CJK 查询降级路径，以及可取消、分批执行的 `rebuildHistoryIndex` 重建能力）+ 可选 SQLite `history_embeddings` 向量表（支持 OpenAI 兼容 HTTP Embeddings 与插件 Embedder，未配置时静默退化为词法+结构化检索）。
   - 多路混合检索管线（`runRetrievalPipeline`）：需求分类、中文常见同义词扩展、时间条件解析、FTS5/BM25 + 结构化毛球之家事实（含历史修订版本识别）+ 可选语义余弦相似度，经 RRF 融合、相邻上下文扩展及实时权限与可见范围二次过滤，防止未授权/跨项目/已重置/已删除内容泄漏。
   - 后台增量记忆整理（`dreaming_state`、`memory_candidate_meta`）：按线程游标增量读取未处理消息，执行只读模型提取、敏感过滤与冲突修订检测，所有建议均写入现有待审候选队列供用户亲自核对；完全保留原有 `offerMemory` 的严格原文子串核验不变量，未放宽任何主聊隐式写记忆边界。

3. **阶段 3：持久化自动化引擎与独立系统执行通道**
   - SQLite 持久化计划与触发记录（`automation_schedules`、`automation_occurrences`），支持全部 5 类触发器：`once`（单次）、`cron`（5 段标准 Cron 及 `@hourly`/`@daily`/`@weekly`/`@weekdays`）、`interval`（固定间隔）、`condition`（内置只读文件变更/任务状态/毛球之家查询/Bot 在线及插件条件边沿触发）与 `event`（宿主可信任务/运行及插件适配器事件触发）。
   - 显式 IANA 时区校验、夏令时 DST 春季缺失时间（gap）与秋季重复时间（fold）确定性计算，以及错过触发策略（`skip` / `coalesce` / `catch_up`）。
   - 独立系统轮次执行通道（`systemTurnWorker` 处理 `chat_jobs` 中 `automation_turn` 与 `goal_turn`），始终使用真实主体 `actor: 'system'`（绝不伪造 `'user'`），在隔离执行话题运行并按通知策略向来源主聊汇报摘要，与普通主聊并行不阻塞。
   - 与旧版 `daily_items` 一次性提醒完全兼容：旧提醒保留原触发路径不双重触发，并在 `/api/v1/automations` 统一聚合展示。

4. **阶段 4–5：持续目标引擎（三模式）、跨上下文 Handoff 与最小插件扩展**
   - 持续目标表（`goals`、`goal_iterations`、`goal_handoffs`）完整支持 `goal`（目标推进）、`iteration`（多轮实验迭代）与 `watch`（条件/事件驱动休眠监控）三种模式。
   - 持久化自主推进循环（`goalWorker`）：基于可信工作 Bot 任务/运行生命周期事件自动唤醒与续跑；在 `server/tasks/index.ts` 与既有 `coordinationWorker` 协同，属于活跃 Goal 的任务自动交由 Goal 引擎单一推进，避免双重协调冲突。
   - 强约束安全边界：证据门控完成（模型无真实核验引用宣称完成会被拦截至 `blocked`，拒绝标记 `completed`）、连续无进展自动暂停、迭代/模型调用/Token 预算硬限暂停（绝不自动抬高预算）、用户追加指令与 `expectedRevision` 版本并发控制、跨上下文 Epoch 结构化 Handoff（严格区分 `verifiedAchievements` 与 `unverifiedClaims`，且来源会话删除/重置后自动失效）。
   - 最小 opt-in 插件能力扩展（`contracts/plugin.ts`、`server/plugins/manifest.ts`、`server/plugins/host.ts`）：新增 `summarizers`、`embeddings`、`retrievers`、`condition_checkers`、`event_adapters` 五类可选注册接口，插件停用或卸载时自动注销并暂停依赖其检查器/适配器的自动计划。

5. **阶段 6：工作台 UI 闭环**
   - 主会话右侧上下文面板（`web-demo/context-panel.js` 集成于 `inspector.js`）：展示模型窗口/保守估算、分段数量、召回统计，支持手动立即压缩、索引重建、分段与实时混合检索测试弹窗、上下文与后台记忆整理配置弹窗。
   - 自动化中心与持续目标详情页（`web-demo/automation.js`、`sidebar.js`、`command-palette.js`、`workspace.css`）：统一管理持续目标、自动计划与传统提醒；支持创建/立即执行/查看记录/暂停/恢复/取消/删除计划，及目标详情的追加指令、预算调整、暂停/恢复/推进/停止与删除；明确展示桌面宿主离线限制与「等待中 ≠ 正在执行」状态提示。
   - 设置联动（`web-demo/main-settings.js`）：模型配置新增可选 `contextWindow`；记忆候选弹窗新增后台整理来源、冲突提示与手动立即整理按钮。

### 部分完成

- **真实外部在线模型/向量服务冒烟**：本地已完整实现 OpenAI Chat Completions / Responses / Anthropic / Gemini 兼容协议的 `usage` 采集、`context_length_exceeded` 识别及 HTTP `/embeddings` 调用，并通过本地受控 HTTP/Fake Provider 测试验证；但未消耗真实外部付费 API 密钥做线上供应商冒烟测试（见第 8 节）。
- **语义检索向量存储**：当前采用 SQLite 本地存储 + 进程内余弦计算（适合个人桌面工作台规模），未引入外部向量数据库或 C++/Native 扩展（符合不引入外部服务依赖的架构约束）。

### 未实现（明确边界）

- **操作系统级后台守护服务（Windows Task Scheduler / Service）**：按现有桌面架构，定时计划与持续目标依赖工作台服务端进程运行；关闭桌面托盘后不会在后台静默拉起，待重新打开工作台后按各计划配置的 `misfirePolicy`（`skip` / `coalesce` / `catch_up`）处理，并在 UI 显著提示。
- **跨设备云端同步或分布式调度集群**：未引入 Redis / Temporal / 远程任务队列，坚持个人本地 SQLite 单真源架构。

---

## 3. 关键架构与设计决策

1. **单行指令前缀约定（兼容既有 `ChatProvider`）**
   - 既有 `server/chat/compatible.ts` 通过首行 `\n` 分割系统指令与 JSON 载荷。所有新增系统提示（压缩、记忆整理、自动化轮次、持续目标轮次）均保持单行指令 + `\n` + JSON 载荷约定，确保所有已有外部模型协议与测试夹具无缝复用。
2. **嵌套事务安全（`inTransaction`）**
   - 任务回执钩子（`applyEvent` → `onTaskLifecycleEvent` → `wakeGoal` / `onHostEvent`）与调度器唤醒路径可能处于外层 `BEGIN IMMEDIATE` 事务中。在 `server/db/index.ts` 新增 `inTransaction(db, fn)`（检查 `db.isTransaction`），避免 SQLite 嵌套事务报错同时保证原子性。
3. **工具 Schema 预算保护**
   - 内置 ~35 个工具序列化后约占 11,000 字符，在极小预算模型或测试配置下容易挤占近期消息与历史分段。最终在 `server/chat/index.ts` 对未开启工具/结构化能力的纯文本外部模型省略工具清单，并在 `server/context/builder.ts` 将工具 Schema 上限约束在输入预算的 45% 以内，优先保障 L0/L1/L2 对话连续性。
4. **与现有 `coordinationWorker` 单一推进权**
   - 当某任务 `brief.goalId` 归属于活跃持续目标时，`server/tasks/index.ts` 的 `queueCoordination` 显式退让，避免传统任务协调器与持续目标引擎同时对同一回执发起冲突决策；普通非 Goal 委派任务完全沿用原有协调机制。
5. **打包规范兼容（不新增 `server/**/*.json`）**
   - 遵循 `scripts/package-desktop.mjs` 的运行文件白名单约束，所有新增配置结构与 Schema 定义均内联于 TypeScript 模块中，无额外未登记静态 JSON 文件。

---

## 4. 新增与修改文件清单

### 新增文件

- **数据库迁移**：`server/db/nextgen.ts`
- **上下文引擎、检索与记忆整理**：
  - `server/context/settings.ts`
  - `server/context/budget.ts`
  - `server/context/segments.ts`
  - `server/context/index-store.ts`
  - `server/context/retrieval.ts`
  - `server/context/builder.ts`
  - `server/context/compaction.ts`
  - `server/context/dreaming.ts`
- **自动化调度与系统轮次**：
  - `server/automation/schedule-time.ts`
  - `server/automation/checkers.ts`
  - `server/automation/index.ts`
  - `server/chat/system-turn.ts`
- **持续目标与跨上下文接力**：
  - `server/goals/handoff.ts`
  - `server/goals/index.ts`
- **前端界面**：
  - `web-demo/context-panel.js`
  - `web-demo/automation.js`
- **自动化测试**：
  - `test/context-engine.test.mjs`
  - `test/retrieval-dreaming.test.mjs`
  - `test/automation-engine.test.mjs`
  - `test/goal-engine.test.mjs`
  - `e2e/context-automation-goals.spec.mjs`
- **文档**：
  - `docs/context-automation-goals-report.md`

### 修改文件

- **后端核心与契约**：`contracts/plugin.ts`、`server/db/index.ts`、`server/index.ts`、`server/api/routes.ts`、`server/sessions.ts`、`server/home/visibility.ts`、`server/tasks/index.ts`、`server/plugins/manifest.ts`、`server/plugins/host.ts`、`server/chat/model-settings.ts`、`server/chat/compatible.ts`、`server/chat/index.ts`、`server/chat/memory.ts`、`server/chat/tools.ts`、`scripts/backup.ts`
- **前端集成**：`web-demo/app.js`、`web-demo/chat.js`、`web-demo/inspector.js`、`web-demo/sidebar.js`、`web-demo/command-palette.js`、`web-demo/main-settings.js`、`web-demo/lib.js`、`web-demo/workspace.css`
- **测试与文档**：`test/upgrade.test.mjs`（主库版本基线断言 `11` → `12`）、`README.md`、`docs/README.md`、`docs/sessions.md`、`plugins/README.md`

---

## 5. 数据库迁移（v11 → v12）与备份说明

- 首次使用新版本打开既有 v11 `workbench.sqlite` 时，`server/db/index.ts` 自动在事务中执行 12 号迁移（`initNextGenSchema`）：
  - `chat_jobs` 表增量添加 `payload TEXT` 列。
  - 新建 `context_segments`、`context_compaction_jobs`、`context_runs`、`history_index_entries`、`history_fts`（FTS5 trigram，若底层 SQLite 不支持则自动记录并启用词法回退）、`history_embeddings`、`dreaming_state`、`memory_candidate_meta`、`automation_schedules`、`automation_occurrences`、`goals`、`goal_iterations`、`goal_handoffs` 及对应索引。
  - 所有历史消息、摘要、提醒（`daily_items`）、记忆、毛球之家记录、任务与原生绑定均原样保留；迁移幂等，支持反复重开，不双重创建旧提醒。
- **备份与恢复**：`scripts/backup.ts` 已纳入 `<data>/context-settings.json`。若历史索引需要重新构建，可在右侧上下文面板点击「重建索引」或调用 `POST /api/v1/threads/:id/context/rebuild-index`。请勿使用旧版程序打开已升级至 v12 的主库。

---

## 6. 配置与使用步骤

1. **配置模型窗口与上下文策略**：
   - 在主聊「设置 → 主聊模型」可为外部模型填写 `contextWindow`（单位 tokens，范围 1024–2000000）。
   - 打开主会话右侧上下文面板（`Ctrl+I`），点击「上下文配置」可调整压缩软/硬阈值、近期完整轮次、自动召回开关、可选专用压缩模型与 HTTP Embedding 端点（不填则默认纯词法+结构化检索），以及后台记忆整理开关与间隔。
2. **手动压缩与混合检索**：
   - 在主聊输入框直接发送 `/compact` 或在右侧上下文面板点击「立即压缩」即可异步/同步生成结构化分段摘要。
   - 点击「分段与召回」可查看所有分段及其出处范围，并在线测试混合检索召回结果。
3. **使用自动化中心**：
   - 从侧栏顶部切换到「自动化」或通过 `Ctrl+K` 进入自动化中心，可统一查看持续目标、自动计划与传统提醒。
   - 新建计划时需明确触发类型（单次/Cron/间隔/条件/事件）、IANA 时区（默认本机时区）、错过策略与用量上限；支持立即执行、暂停、恢复、查看历史执行记录与删除。
4. **创建与控制持续目标（Goal / Iteration / Watch）**：
   - 在自动化中心点击「新建持续目标」，选择运行模式、验收条件、硬性约束、预算上限与通知策略（亦可在主聊通过自然语言调用 `goal_manage` / `automation_manage` 工具管理）。
   - 在目标详情页可实时追踪当前阶段、关联工作话题、已核对证据、跨上下文 Handoff 记录与迭代日志，并随时追加新指令、在硬限内调整预算、暂停、恢复、手动推进一轮或彻底停止。
5. **插件扩展**：
   - 在插件 `plugin.json` 的 `capabilities` 中按需声明 `summarizers`、`embeddings`、`retrievers`、`condition_checkers`、`event_adapters`，并在 `activate(ctx)` 中注册对应处理器；经所有者代码审查信任后生效。

### 持续目标的验收方式

在创建或编辑目标时保留每条「验收条件」的原文。按需在「自动验收规则」填写 JSON 数组，也可以在目标 API 或 `goal_manage` 中传入 `acceptanceChecks`。每条规则的 `criterion` 对应一条原文，未配置规则的条件使用工作任务的所有者验收。

```json
[
  {"criterion": "运行单元测试", "kind": "test", "command": "node --test test/goal.test.mjs"},
  {"criterion": "交付报告可读", "kind": "file", "path": "report.md"},
  {"criterion": "P95 低于 50 ms", "kind": "metric", "command": "node benchmark.mjs", "metric": "p95_ms", "operator": "<", "value": 50},
  {"criterion": "交付说明清晰", "kind": "model"}
]
```

- `test` 以目标授权委派的 Codex 工作运行所报告的原生命令结果为准，命令文字须与实际工作话题中的执行记录一致。成功条件为明确的整数退出码 `0`。命令在该委派配置的工作目录内执行。连接器读取 `commandExecution` 完成回执并关联具体运行，同一工作任务分多轮执行时可保留各轮仍适用的验收证据。 [Codex app-server 协议](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
- `file` 检查当前授权目录中的实际文本内容。可指定绝对路径。如果只有一个资料读取目录，也可填写相对该目录的路径。对于授权工作 Bot 报告的交付物，相对路径以它的工作目录为准。
- `metric` 使用同类原生命令的成功回执，要求输出是一个 JSON 对象，例如 `{"p95_ms":42}`。取指定键的有限数值，支持 `<`、`<=`、`=`、`>=`、`>`。
- `model` 明确授权模型根据成果评估一条主观条件。目标详情会显示模型判断及其依据。旧目标的自然语言条件和所有者核对继续有效，详情和交接分别展示宿主核对、模型评估、人工确认及待核对状态。

所有条件满足时可完成目标。只有工作 Bot 的文字确认、通用产物退出码或模型提供的虚构引用时，客观条件保持待核对。无明确条件的目标仍需目标范围内的可核对成果，监控目标也可依据真实的计划触发结算。

---

## 7. 外部源码借鉴与许可证说明

- 本次升级未复制或移植任何第三方外部仓库源码，也未新增外部运行时 npm 依赖包；全部上下文引擎、FTS5 混合检索、调度时区/DST 计算、持续目标状态机与插件扩展均在现有 Node 22 + `node:sqlite` + TypeScript + Vanilla ESM 前端架构内原生实现。
- 现有第三方依赖与许可证声明保持见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。

---

## 8. 实际验证记录与分类证据

### 8.1 命令汇总与退出码

| 验证类别 | 实际执行命令 | 退出码 | 结果统计 |
| --- | --- | --- | --- |
| 类型静态检查 | `npm.cmd run check` (`tsc --noEmit`) | `0` | 通过（0 错误） |
| 离线单元 + 受控本地 HTTP/WS 集成测试 | `npm.cmd test` (`node --test "test/*.test.mjs"`) | `0` | **104 通过 / 0 失败 / 0 跳过**（耗时 19.98s） |
| 受控真实后端 + Playwright Chromium 端到端测试 | `npm.cmd run test:e2e` (`playwright test`) | `0` | **28 通过 / 0 失败 / 0 跳过**（耗时 19.4s） |

### 8.2 新增针对性验证覆盖明细（按验证性质区分）

1. **离线纯逻辑单元测试（零外部网络）**：
   - `test/context-engine.test.mjs`：中英文/JSON 预算估算、配置窗口与估算透明标注、`usage` 规范化、超长会话软/硬压缩、`/compact`、上下文溢出最多 1 次紧急压缩重试、跨项目与权限隔离。
   - `test/automation-engine.test.mjs`（用例 1）：IANA 时区、Cron 表达式、美国夏令时春季跳跃（gap）与秋季重复（fold）计算、`skip`/`coalesce`/`catch_up` 错过策略。
2. **受控本地 HTTP/WS/假时钟集成测试（真实 SQLite + 真实 Express/HTTP 服务 + 可控 Fake Provider / Fake Node）**：
   - `test/retrieval-dreaming.test.mjs`：
     - **混合检索评测基准实测输出**：`[Retrieval Benchmark] Keyword+Structured Recall@5: 5/6, Hybrid Recall@5: 6/6`（覆盖同义改述、时间约束查询、事实修订历史版本、跨项目隔离、重置隔离与无语义回退）。
     - 后台记忆整理增量游标、证据来源追踪、冲突修订识别、敏感内容拦截，及 `offerMemory` 严格子串校验回归。
   - `test/automation-engine.test.mjs`（用例 2）：单次/周期/条件边沿/事件触发、重复事件去重、重启恢复、预算暂停、系统主体隔离会话执行与主聊并发。
   - `test/goal-engine.test.mjs`（4 个场景）：
     - **案例 A**：Goal 模式自主委派工作 Bot、休眠等待受控节点回执、自动续跑并核对证据后完成；无真实证据宣称完成被拦截至 `blocked`；与 `coordinationWorker` 无重复协调。
     - **案例 B**：Iteration 多轮迭代、跨上下文 Epoch Handoff 接力、预算上限自动暂停与用户恢复、连续无进展自动暂停，以及 Watch 模式无事件零调用休眠与条件触发唤醒。
     - 插件五类新能力注册执行，及插件卸载后自动暂停依赖其检查器/适配器的计划。
     - v11 旧库 fixture 平滑迁移至 v12、数据完整保留且重复打开不产生重复提醒。
3. **受控真实服务端 + 浏览器 UI 端到端测试（Playwright Chromium）**：
   - `e2e/context-automation-goals.spec.mjs`（2 个完整闭环）：
     - 主会话上下文面板真实预算展示、手动压缩生成分段、分段与混合检索弹窗实时召回验证、上下文配置保存。
     - 自动化中心全闭环：新建 Cron 计划、立即执行、查看执行记录、暂停/恢复；新建 Iteration 持续目标、进入详情页观察首轮自主执行与证据记录、追加用户指令、暂停并二次确认停止。
   - 既有 26 个桌面/工作台/UX 回归测试全部通过，无回归。
4. **真实外部付费服务验证（未运行）**：
   - 未连接真实付费 OpenAI / Anthropic / Gemini / 外部 Embedding API 进行线上调用验证；相关协议兼容与错误码识别仅通过本地受控 HTTP mock 覆盖。如需在线验证，请配置个人密钥环境变量后在隔离数据目录手动测试。

---

## 9. 已知限制、遗留观察与后续建议

1. **桌面离线限制**：关闭工作台进程后定时计划与持续目标不会触发，重启后按 `misfirePolicy` 补执行或合并。后续如确有无人值守需求，可考虑单独评估 Windows 计划任务注册（需显式系统权限授权）。
2. **语义检索默认关闭**：为避免默认依赖外部付费 Embedding 或大体积本地模型，系统默认启用 FTS5 + 结构化混合检索；若需更强中文跨词召回，可在「上下文配置」中配置 OpenAI 兼容 Embedding 端点或通过插件注册本地 Embedder。
3. **遗留稳定性观察（不属本次改造范围，仅记录）**：本次基线及全量回归测试运行中未发现既有测试失败；桌面打包仍要求 `build/agent-manager/agent-manager.exe` 预先构建完备且打包前退出所有占用 `dist/` 的工作台进程。
4. **后续建议**：
   - 可按需为 `web-demo/sidebar.js` 的「自动化」徽章计数接入 SSE 实时推送刷新，使其在目标详情页新增/停止目标后立刻同步侧栏数字，无需切回总览页。
   - 可在真实模型密钥环境下对 `contextWindow` 较小与较大的实际模型（如 32k / 128k）执行一次手工长会话 `/compact` 与连续多轮 Goal 推进抽检，微调默认软/硬压缩阈值。
