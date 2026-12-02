# 毛球工作台 v17｜运行能力、低干预授权与可靠交付整改验收报告

- **日期**：2026 年 12 月 2 日
- **平台**：Windows x64（Node.js `v22.22.3` / npm `12.0.2` / Electron `45.5.0`）
- **基线提交**：`8dd0255ce7b5675257f030aaba6bd1fc856ac182`（按所有者指令提交并推送至 `main`）
- **执行依据**：`f:\maoqiubot_v17_execution.txt`（阶段 0–7 逐项复核、定向回归、全量验证与 Windows 成品烟测）

---

## 一、B01–B13 基线复核结论与修复摘要

| 编号 | 基线核查结论 | 整改落地 | 回归证据 |
| --- | --- | --- | --- |
| **B01** | `budget.ts` 与 `tools/shared.ts` 多处硬编码 `100` 上限；`continueBudget` 拒绝 `nextHard > 100`；前端 `chat.js:1881` 缺省 `policy.toolHardLimit` 存在 `NaN` 风险。 | `toolBudget` / `toolHardLimit` 可配置范围升至 `5..500` / `10..500`（默认维持 `10` / `100` 保持兼容）；移除 `continueBudget` 硬编码 100 锁死；补全前端兜底与暂停说明（已用/硬限/生效来源/暂停原因）。 | [v17-budget-timeout.test.mjs](../../test/v17-budget-timeout.test.mjs) · [chat-budget.test.mjs](../../test/chat-budget.test.mjs) |
| **B02** | 新建小毛球默认仅 `12 步 / 120s`，上限 `50 / 600s`；默认值与显式硬限混用，导致后台任务被子 Bot 默认值压低。 | 新增 `BUDGET_PRESETS`（`quick`/`standard`/`complex`），新子 Bot 默认升至 `40 步 / 900s`（上限 `200 步 / 3600s`）；记录 `explicitLimits` 区分默认配额与显式硬限，旧库行不静默覆盖；`subbot-runtime.ts` 补齐显式 `deadlineTimer`。 | [subbot-execution.ts](../../server/chat/subbot-execution.ts) · [v17-budget-timeout.test.mjs](../../test/v17-budget-timeout.test.mjs) |
| **B03** | 模型超时默认 `60s` 上限 `180s`；`provider.ts` Codex 固定 `180s`；`compatible.ts` 无流式空闲超时；`coordination.ts` 4 步共享 1 次超时；`compatible.ts:134` 为 Embedding 30s 限幅（非生成，但缺少 504 映射）。 | 模型 `timeoutMs` 默认 `300s`、上限 `1800s`；新增 `connectTimeoutMs`（探测/发现/Embedding 保留短超时并映射 504）与 `streamIdleTimeoutMs`（按任意 SSE 帧含纯推理 `reasoning_content` 重置空闲看门狗，仍受总时限与外部 `AbortSignal` 约束）；`codexChat` 与 `coordination` 遵守实际任务/单步 `timeoutMs`；安全区分 `429 (Retry-After)` / `502/503/504` 有界退避重试（`401/403/500` 及后台压缩/API Bot 不盲重试）；大上下文模型默认 `outputTokens=4096`（上限 `32768`），未声明窗口的旧模型保持 `1600` 兼容。 | [compatible.ts](../../server/chat/compatible.ts) · [model-settings.ts](../../server/chat/model-settings.ts) · [provider.ts](../../server/chat/provider.ts) · [coordination.ts](../../server/chat/coordination.ts) |
| **B04** | `system-turn.ts:370/687/1156` 存在隐藏二次截断（`20 步 / 15 调用 / 600s`）且被默认子 Bot 压至 `120s`；纯提醒计划默认绑定 200 次终身模型调用上限。 | 移除所有隐藏二次截断；通过 `resolveEffectiveBudget(..., { source: 'schedule' \| 'goal' })` 让 30 分钟/大步数配置真实生效，仅当子 Bot 显式设置了更严格硬限时才压低；非模型动作（`reminder`/`deterministic`/`goal_wake`）`maxModelCallsTotal` 默认为 `null`；新增可选 24 小时滚动 `maxModelCallsPerDay`。 | [system-turn.ts](../../server/chat/system-turn.ts) · [automation/index.ts](../../server/automation/index.ts) · [v17-budget-timeout.test.mjs](../../test/v17-budget-timeout.test.mjs) |
| **B05** | 持续目标默认仅 12 迭代 / 80 调用 / 100 步 / `maxNoProgress=3`，且子 Bot 执行目标触及每轮分段上限时直接 `block` 而非续轮。 | 默认升级至 `30 迭代 / 每轮 35 步 / 30 模型调用 / 15 分钟 / 累计 400 调用 / 500 步`（支持 `quick`/`standard`/`complex` 预设与 `maxNoProgress` 3/5/8）；保留全部证据驱动防空转与累计预算保护；子 Bot 非显式硬限的分段界线支持 `schedule_next` 接力。 | [goals/index.ts](../../server/goals/index.ts) · [goal-guards.test.mjs](../../test/goal-guards.test.mjs) |
| **B06** | 审批固定 10 分钟有效，到期后 `expireApprovals` 清空 `operation` 并直接 `cancelled`，整轮进度与检查点丢失。 | 常规审批默认 24 小时（UI 可配 1–24 小时），高风险操作（插件/权限/模型/删除/重置）保持 10 分钟短时效；过期后保留 `awaiting_approval` 与 `checkpoint`，仅发送 1 条提示，普通点击仍返回 409 绝不自动放行，用户显式 `refresh: true` 核对后方可恢复续跑；支持非高风险操作同轮同类合并授权（`turn_tool_scope`）。 | [approval.ts](../../server/chat/approval.ts) · [v17-auth-approval.test.mjs](../../test/v17-auth-approval.test.mjs) |
| **B07** | 日常协作需在多个弹窗逐项勾选；`subbot_manage(create)` 省略 `projectIds` 时在 `tools.ts:177` 漏检 `allowedProjectIds`；安全降级（停止/暂停/取消）与常规项目内写入仍多次弹窗。 | 新增所有者显式可选预设 `authorizationPreset: 'project_autonomous' \| 'conservative'`（默认仍保持保守，UI 一键应用与一键撤销）；修复 `subbot_manage(create)` 项目白名单默认补齐；在 `routineRouting`/`routineWrites` 开启后豁免安全降级（`task_control cancel`、`automation/goal pause/stop/cancel`）及可逆项目内协作写入（`handoff`、同项目笔记更新、提醒、同项目分享与显式交接）；跨项目、个人记忆提权、删除与插件激活仍严格阻断/确认。 | [tools/shared.ts](../../server/chat/tools/shared.ts) · [tools.ts](../../server/chat/tools.ts) · [subbots.js](../../web-demo/subbots.js) · [v17-auth-approval.test.mjs](../../test/v17-auth-approval.test.mjs) |
| **B08** | `automation_schedules.authScope` 未校验 `sourceMessageId` 真实性，未区分缩权/改名与扩权升级，无计划有效期。 | 创建时强校验 `sourceMessageId` 属于来源会话的真实用户消息；新增 `approvalOrigin`（`user_direct` / `approved_chat_tool` / `internal_goal_wake` / 旧数据 `legacy`）、`authVersion` 与 `expiresAt`；新增 `classifyScheduleChange` 区分安全缩权/改名（在预授权下免重批）与扩权升级（必须确认并递增 `authVersion`）；到期自动暂停。 | [automation/index.ts](../../server/automation/index.ts) · [v17-schedule-idle.test.mjs](../../test/v17-schedule-idle.test.mjs) |
| **B09 / B11** | `delivery.ts` 空文本先判 `partial`、`doneWhen` 先于副作用检查；`subbot-runtime.ts` 超时进入 `catch` 直接标 `failed`，导致真实 DOCX 核验通过却因最后汇报超时失败；`goals/evidence.ts` 忽略 `delivery.deliverables`。 | 推出统一 `evaluateSubbotTaskAcceptance`：严格先核验未答复阻塞、规范漂移（`supervisionState.specOutdated`）、未恢复写入失败/未明异步副作用、当次 `(taskId, runId)` 真实磁盘交付物校验与外发要求；仅当全部客观条件满足且无 `doneWhen`/撤权/外发要求时，汇报超时可由宿主生成确定性完成回执并放行下游；5 类反例均严格不放行；补齐 `goals/evidence.ts` 对 `deliverables` 的核验支持。 | [delivery.ts](../../server/chat/delivery.ts) · [subbot-runtime.ts](../../server/chat/subbot-runtime.ts) · [evidence.ts](../../server/goals/evidence.ts) · [v17-delivery-acceptance.test.mjs](../../test/v17-delivery-acceptance.test.mjs) |
| **B10** | `sandbox-client.ts` 无 invoke 超时、忽略 `AbortSignal` 挂死后不回收、缺进程树强杀与 `onExit` 崩溃清理；文档与 UI 仍写“宿主进程运行”。 | 补齐 invoke 有界超时（默认 120s）与取消宽限期（默认 3s）、Windows `taskkill /T /F` & POSIX 进程组强杀、并发同行受影响调用显式 `PLUGIN_WORKER_TERMINATED_COLLATERAL` 错误码、IPC `disconnect`/`error` 与 worker `deactivating` 围栏、宿主 `onExit` 即时注销与错误展示、停用/卸载强停挂死插件；更新 `plugins/README.md`、`extensions.js`、`chat.js` 准确声明子进程故障隔离非 OS 沙箱。 | [sandbox-client.ts](../../server/plugins/sandbox-client.ts) · [sandbox-worker.ts](../../server/plugins/sandbox-worker.ts) · [host.ts](../../server/plugins/host.ts) · [v17-plugin-resilience.test.mjs](../../test/v17-plugin-resilience.test.mjs) |
| **B12** | `system-turn.ts` 将 `contextWindow` 令牌数错当字符数传给 `assertSpecsFitBudget`，`subbot-runtime.ts` 与 `api-bots.ts` 各自估算。 | 新增共享 `specBudgetChars(model, settings)` 统一基于 `computeBudget` 派生权威规范字符上限，保持 256K 动态窗口机制不变。 | [context/budget.ts](../../server/context/budget.ts) · [system-turn.ts](../../server/chat/system-turn.ts) · [subbot-runtime.ts](../../server/chat/subbot-runtime.ts) · [api-bots.ts](../../server/tasks/api-bots.ts) |
| **B13** | 缺少跨聊结构化显式交接、引用失效重检与 `bot_messages.status='acted'`；`sessions.ts:131` 误判 `codex_cli` 导致 Codex 子 Bot 分享恒拒绝；条件检查器报错无限轮询、目标长等待无自停。 | 复用 `messages(shared_context)` + `thread_shares` 实现 `createExplicitHandoff` / `thread_handoff` / `POST /threads/:id/handoff`（含幂等去重、密钥拦截、读时重检失效引用与规范漂移告警）；修复 `sessions.ts` `codex` 协议判断；补齐 `bot_messages` 接收方资料权限校验、`status='acted'` 与原生转发 `refs`；补齐条件检查连续报错指数退避（连续 5 次自动暂停）与目标 `maxWaitMs` 长等待自动暂停。 | [sessions.ts](../../server/sessions.ts) · [history-threads.ts](../../server/chat/tools/history-threads.ts) · [teams.ts](../../server/subbots/teams.ts) · [v17-handoff-sharing.test.mjs](../../test/v17-handoff-sharing.test.mjs) · [v17-schedule-idle.test.mjs](../../test/v17-schedule-idle.test.mjs) |

---

## 二、限制与授权矩阵（整改前后对照）

| 入口 | 整改前默认 / 上限 | 整改后默认 / 上限 | 最终生效来源优先级 | 达限行为与是否需人工介入 |
| --- | --- | --- | --- | --- |
| **主聊 / 侧聊** | 软 `10` / 硬 `100`（上限 `100`，`continueBudget` 锁死 `100`） | 软 `10` / 硬 `100`（可配置上限 **`500`**，`continueBudget` 跟随策略上限） | `min(策略硬上限, 会话/单轮硬限)` | 软限自动 +10；触及硬限 `budget_paused` 显示来源并可一键续行。 |
| **内部小毛球直聊 / 委派** | `12 步 / 12 工具 / 120s`（上限 `50 / 600s`） | 新建默认 **`40 步 / 40 工具 / 900s`**（上限 **`200 步 / 3600s`**；旧库值保持不变） | `resolveEffectiveBudget`：`min(任务/会话限, 策略硬限, 子 Bot 权限)`，标注来源 | 超过 `deadline` 显式定时器中止；客观交付通过时汇报超时可生成宿主确定性完成回执。 |
| **原生 Codex (`codexChat`)** | 固定 `180s` | 默认 **`300s`**，遵循调用方任务剩余 `timeoutMs`（最高 **`1800s`**） | `options.timeoutMs ?? 300_000` | 超时终止子进程；不提前腰斩长任务。 |
| **兼容 HTTP 模型** | `timeoutMs`: `60s`（上限 `180s`）；`outputTokens`: `1600`（上限 `16384`）；无流式空闲超时 | `timeoutMs`: **`300s`**（上限 **`1800s`**）；`connectTimeoutMs`（探测/Embedding 上限 30s）；`streamIdleTimeoutMs`（默认 `min(timeoutMs, 120s)`）；`outputTokens` 大窗口默认 **`4096`**（上限 **`32768`**） | 探测取 `connectTimeoutMs`；流式按任意 chunk 重置空闲超时，仍受 `timeoutMs` 与外部 `AbortSignal` 封顶 | 流式持续思考/输出不误杀；静默超空闲超时或触及总截止返 504；429/502/503/504 在输出前有界退避重试最多 2 次。 |
| **后台协调器** | 4 步共用单次 `60s / 180s` | 每步独立 `stepTimeoutMs`（默认 `300s` / 配置超时），总任务封顶 `max(2x, 300s)` | 单步与任务两层超时分离 | 单步/总超时记安全错误类别，不重复执行。 |
| **自动化计划 (`automation`)** | `8 步 / 6 调用 / 120s`；运行时隐藏截断 **`20 步 / 15 调用 / 600s`**；全类型默认 `200` 终身模型调用 | `agent_turn` 默认 **`35 步 / 30 调用 / 900s`**（上限 **`150 / 100 / 3600s`**）；非模型类型 `maxModelCallsTotal = null`；支持 `maxModelCallsPerDay`；**移除全部隐藏截断** | 计划预算生效；仅子 Bot **显式硬限**可压低计划预算 | 单次触限 `budget_paused`；累计触限计划 `budget_paused`；授权到期自动暂停；条件检查连续错 5 次自动暂停。 |
| **持续目标 (`goal`)** | `12 轮 / 每轮 10 步 / 8 调用 / 180s`；运行时隐藏截断 **`30 步 / 20 调用 / 600s`**；`maxNoProgress=3` | 默认 **`30 轮 / 每轮 35 步 / 30 调用 / 900s / 累计 400 调用 / 500 步`**；支持 `maxWaitMs`（默认 24h）；`maxNoProgress` 3/5/8 | 同上，非显式硬限的子 Bot 分段可 `schedule_next` 接力 | 累计超限 `budget_paused`；真实无进展或等待超 `maxWaitMs` 自动暂停。 |
| **审批等待 (`approval`)** | 固定 `10 分钟`，到期清空 `operation` 并 `cancelled` | 常规默认 **`24 小时`**（可配 1–24h），高风险保持 **`10 分钟`**；过期保留 `checkpoint` | `approvalTtlForTool` + 实时 `stamp` 校验 | 过期仅通知 1 次，普通点击仍 409 拒绝，需显式 `refresh: true` 核对恢复。 |
| **插件子进程 (`sandbox`)** | 无 invoke 超时；取消不回收挂死 worker；无进程树强杀 | 默认 invoke `120s`、取消宽限 `3s`；Windows `taskkill /T /F` 进程树强杀；崩溃即时注销 | 宿主强制边界 | 挂死强杀后同行并发调用标 `PLUGIN_WORKER_TERMINATED_COLLATERAL`，不盲重放。 |

---

## 三、确认弹窗次数对照与保留的安全门禁

| 典型场景 | 整改前确认次数 | 整改后确认次数（启用「项目内自主协作」预设） | 说明 |
| --- | --- | --- | --- |
| 同项目主聊建小毛球 + 写规范 + 记笔记 + 归档 | **4 次** | **0 次** | 已由 `v17-auth-approval.test.mjs` 实测验证。 |
| 同项目自然语言显式结构化交接 (`thread_handoff`) | 每次 1 次 | **0 次** | 同项目预授权放行，不复制全量聊天与凭据。 |
| 同一轮中多次连续同类可逆写入（未开预授权） | N 次 | **1 次**（勾选“本轮同类操作免再确认”） | 仅限非高风险操作，绑定 `(executorId, projectId, tool)` 与实时 `stamp`。 |
| 定时计划改名 / 降频 / 降预算 / 暂停 / 停止 | 每次 1 次 | **0 次**（开启 `routineRouting` 后） | 由 `classifyScheduleChange` 判定为安全缩权/降级。 |
| 跨项目建 Bot / 跨项目交接 / 给小毛球开个人记忆 | 拦截 / 确认 | **仍然 403 拦截或强确认** | 严格保留项目隔离与权限上限。 |
| 删除待办 / 遗忘长期记忆 / 激活或回滚插件 / 计划扩权 | 每次 1 次 | **仍然每次 1 次（高风险 10 分钟短时效，不可批量豁免）** | 严格保留高风险、外传、凭据与不可逆门禁。 |

---

## 四、SQLite 兼容、迁移与回退策略

- **零破坏性 DDL 变更**：本轮新增的所有预算预设、`explicitLimits`、`approvalOrigin`/`authVersion`/`expiresAt`、`maxModelCallsPerDay`、`maxWaitMs`、审批过期标记与结构化显式交接载荷均复用现有 JSON 列（`subbots.permissionsJson`、`automation_schedules.budgetConfig`/`authScope`、`goals.budgetConfig`、`chat_jobs.operation`/`checkpoint`、`messages.data` + `thread_shares`），**无需表重建或新增平行数据表**。
- **向后兼容**：
  - 旧库中的小毛球权限保留原值不静默改写；`isExplicitSubbotLimit` 将偏离旧默认值（`12/12/120000`）的定制值识别为显式硬限。
  - 旧库中的定时计划缺少 `approvalOrigin` 时在读取层标记为 `'legacy'`，不伪造历史批准记录。
  - 旧版 `v11`/`v14`/`v15` 升级测试继续全部通过。
- **回退方式**：
  - 源码回退：`git checkout -- .` 或回到基线提交 `8dd0255ce7b5675257f030aaba6bd1fc856ac182`。
  - 桌面包回退：退出托盘中的 `Xiaomaoqiu.exe` 与 Agent 管理窗口，将本次自动留档的旧包 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261202-215554` 移回 `dist/Xiaomaoqiu-win32-x64`。

---

## 五、全量验证与 Windows 成品烟测结果

| 检查项 | 执行命令 | 退出码 | 实际结果 |
| --- | --- | --- | --- |
| TypeScript & checkJs | `npm.cmd run check` | `0` | 零错误通过 |
| 未使用声明检查 | `npm.cmd run check:unused` | `0` | 通过（81 个 JS/CJS/MJS 文件 + TS 源码） |
| Prettier 格式检查 | `npm.cmd run format:check` | `0` | 全部受控文件符合格式规范 |
| Diff 空白/格式检查 | `git diff --check` | `0` | 无异常空白或冲突标记 |
| 全量单元测试（含新增 6 个 v17 套件） | `npm.cmd test` | `0` | **187 项：186 通过，0 失败，1 跳过**（Unix `SIGTERM` 用例，Windows 正常跳过；相较基线 172 项新增 15 项回归全部通过） |
| Playwright 浏览器 E2E | `$env:MAOQIU_E2E_BROWSER_CHANNEL='msedge'; npm.cmd run test:e2e` | `0` | **37 / 37 通过**（24.1s） |
| 依赖安全审计 | `npm.cmd audit --audit-level=low` | `0` | `found 0 vulnerabilities` |
| Windows 桌面打包 | `npm.cmd run package:desktop` | `0` | 新包生成于 `dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`；旧包自动留档至 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261202-215554`（复用 `build/agent-manager/agent-manager.exe`） |
| Windows 成品 EXE 烟测 | `node scripts/smoke-closeout-desktop.mjs E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe` | `0` | 隔离中文路径下小毛球建/归档/恢复、依赖状态、无 Python/LibreOffice Markdown 预览、随包 Playwright MCP 公网导航及正常退出全部通过（隔离目录 `build/成品 中文空间-brmqvl`） |

### 本机外部工具与原生构建实测状态

- **已实测可用**：`MarkItDown 0.1.9`、`Pandoc 3.14`、`ripgrep 16.0.0`（位于 `build/document-tools/`）、`Playwright MCP 0.0.86`（调用本机 Edge）。
- **本机外部阻塞 / 未实测项（如实标注，未宣称通过）**：
  1. **LibreOffice (`soffice`)**：本机未安装，转换接口按预期返回 503 并保留原文件；真实 Office-to-PDF 渲染未在本机验证。
  2. **Rust / Cargo 原生 `agent-manager` 重编**：本机未安装 `cargo`，桌面打包按仓库规范复用了现有 `build/agent-manager/agent-manager.exe` 及两份许可证声明。
  3. **GitHub MCP / Context7 MCP 实网联机**：未配置用户 GitHub 只读凭据（401）及受限网络端点，未复制外部凭据也未绕过网络策略。
  4. **真实外部 Agent 多轮联机（Codex / DSH / Hermes 混合组）**：本机当前 `PATH` 无 `codex`/`dsh` CLI（仅检测到 `hermes.exe`），未执行需要真实外部账号配额的实网混合组闭环及 1–2 小时/隔夜连续运行验收（定时调度、长等待与超时边界已由可控时钟单测覆盖，真实隔夜运行待在具备账号配额的隔离环境中单独执行）。
  5. **远端 GitHub Actions CI**：本报告写入于 `git push` 之前，推送后需在 GitHub Actions 页面核对远端 CI 运行结果。

---

## 六、修改与新增文件一览

- **服务端核心**：`server/chat/principal.ts`、`server/chat/subbot-execution.ts`、`server/chat/budget.ts`、`server/chat/model-settings.ts`、`server/chat/provider.ts`、`server/chat/compatible.ts`、`server/chat/coordination.ts`、`server/chat/index.ts`、`server/chat/subbot-runtime.ts`、`server/chat/system-turn.ts`、`server/chat/approval.ts`、`server/chat/delivery.ts`、`server/chat/tools.ts`、`server/chat/tools/shared.ts`、`server/chat/tools/history-threads.ts`、`server/chat/tools/automation-goals.ts`、`server/subbots/index.ts`、`server/subbots/teams.ts`、`server/automation/index.ts`、`server/goals/index.ts`、`server/goals/evidence.ts`、`server/goals/handoff.ts`、`server/context/budget.ts`、`server/context/compaction.ts`、`server/sessions.ts`、`server/tasks/index.ts`、`server/tasks/api-bots.ts`、`server/api/routes.ts`、`server/self-improve/index.ts`、`server/plugins/sandbox-client.ts`、`server/plugins/sandbox-worker.ts`、`server/plugins/host.ts`
- **前端与文档**：`web-demo/main-settings.js`、`web-demo/chat.js`、`web-demo/subbots.js`、`web-demo/automation.js`、`web-demo/extensions.js`、`plugins/README.md`、`docs/reports/v17-runtime-delivery-report.md`
- **新增回归测试**：`test/v17-budget-timeout.test.mjs`、`test/v17-auth-approval.test.mjs`、`test/v17-delivery-acceptance.test.mjs`、`test/v17-handoff-sharing.test.mjs`、`test/v17-schedule-idle.test.mjs`、`test/v17-plugin-resilience.test.mjs`
