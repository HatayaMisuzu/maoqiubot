# 小毛球 v18 自主执行、动态空间与持续维护使用说明

本指南覆盖已落地的三阶段能力：**动态更新空间（如羊毛日报）**、**长期项目维护与个人数字入口**、以及**有效自主迭代、经验/Skill 成长与安全回退**。

---

## 一、动态更新空间（以“每天早八羊毛日报”为例）

### 1. 主聊一句话创建
- 先在「插件管理」启用内置网页搜索插件 `web` 并配置公开搜索后端（Brave 或 SearXNG）。
- 在主聊直接说例如：“帮我建一个每天早上 8 点自动更新的羊毛日报空间，收集公开可核实优惠并按类目整理”。
- 毛球会通过 `home_dynamic_space_setup` 一次性创建/复用对应项目、结构化空间集合（`space_collections`）以及带 `spaceDelivery` 与 `webSearch` 授权范围的定时计划。

### 2. 查看、筛选、收藏与保护用户结构
- 在工作台「毛球之家」进入对应空间：
  - 顶部状态栏展示最近一次真实宿主核验状态（`delivered` / `delivered_empty` / `partial` / `failed`）、**立即刷新**按钮和**运行与来源记录**。
  - 集合支持快捷筛选（全部 / 本期 / 收藏 / 已忽略）、按类目/状态下拉过滤和关键词检索。
  - 点击条目上的**收藏**或**忽略**时，系统自动记录 `user_edited_fields`；后续后台更新同一 `sourceKey` 时绝不覆盖用户已编辑的收藏、忽略、备注，也不覆盖用户调整过的空间布局。

### 3. 修改时间、暂停、重试与打开结果
- 修改计划时间或主题/域名限制：在主聊说明调整需求（或调用 `home_dynamic_space_setup(action='update')` / 自动化中心编辑计划）。扩大站点/工具/项目授权时按既有确认机制走授权。
- 暂停/恢复/立即重跑：自动化中心或空间状态栏点击「立即刷新」，计划暂停或撤销授权后会立刻阻断后续后台写入。
- 点击主聊任务回执或到期通知上的「打开动态空间」可直接跳回该空间视图。

---

## 二、长期项目维护、常驻运行与工作现场

### 1. 配置长期项目维护（初版 → 维护 → 健康休眠）
- 创建 `mode: 'watch'` 且开启 `maintenancePolicy.enabled = true` 的持续目标（`POST /api/v1/goals` 或 `goal_manage`）：
  - **初版转维护**：`phase: 'bootstrap'` 完成后不终结目标，而是自动切入 `maintaining` 并进入健康休眠（`hibernating: true`）。
  - **健康休眠零调用**：空窗期内连续轻量检查（如 `workspace_snapshot`、`github_events` ETag 304 轮询）不调用大模型；收到新事件或到达复查时间时自动唤醒。
  - **忙时事件不丢失**：目标执行期间到达的新事件自动写入事务型收件箱（`automation_event_inbox`），相同事件幂等去重、不同事件分别保留、重启后未确认批次自动恢复。
  - **滚动预算与累计硬限**：支持 24h 等滑动窗口滚动预算（耗尽后自动等待至最早用量移出窗口并恢复），同时保留不可绕过的累计硬限，子目标与重试用量全部归属父目标账本。

### 2. 个人数字入口与接手原现场
- 主聊中询问项目进展或交办日志时，毛球通过 `project_work_context` 按真实 `projectId` 查询工作区、任务/运行/审查状态、维护目标与原始 `workThreadId`，不新建重复会话。
- 需要本地操作时，支持授权目录下的文件定位（`local_files_reveal`）与可见窗口查询（`desktop_windows_list`）。
- 持久化隔离浏览器：默认仍使用关闭即清理的临时 profile；仅在用户显式启用持久化隔离 profile 时复用 Playwright `launchPersistentContext`（带独立目录锁），并可随时通过 `mcp_browser_reset_profile` 一键撤销清理。

### 3. 常驻部署与桌面附着模式（Windows）
- **单宿主约束**：同一 `dataDir` 通过 `host.lock` 强制单宿主运行，避免重复调度。
- **独立宿主 + 桌面附着**：先运行 `npm start` 启动后台宿主，再设置环境变量 `MAOQIU_ATTACH_URL=http://127.0.0.1:4177` 启动桌面端即可直接附着，不再启动第二个调度器。
- **可选 Windows 任务计划程序脚本**（不默认开启）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action status
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action install
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action start
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action stop
  powershell -ExecutionPolicy Bypass -File scripts\windows-service.ps1 -Action uninstall
  ```

---

## 三、有效自主迭代、经验成长与自我维护回退

### 1. 设置项目长期方向与反过度工程化
- 在现有项目规范 `project_specs` 中维护简短项目方向（用途、优先级、明确不做什么、允许自主维护范围），无需独立规则库。
- 候选改进遵循固定基线对比（`server/self-improve/experiments.ts`）：
  - 真实改善或**同等效果下降低复杂度（简化）** → `keep`；
  - 仅增加无收益检查/冗余层级或出现回归 → `discard`（记录标准化指纹与重试条件到 `rejectedHypotheses`，无新证据不重复尝试）；
  - 证据尚不充分 → `defer`（保持稳定版）；
  - 候选偏离或篡改固定评价标准摘要（`criteriaDigest !== expectedCriteriaDigest`）→ 宿主自动拒绝并标记 `tampered: true`。

### 2. 经验 → 候选 → 试用 → Skill 合并与回退
- 通过 `experience_manage` 或 `/api/v1/workbench/experiences` 管理可复用经验：
  - 项目经验严格隔离在 `project:<id>` 范围，绝不向其他项目泄漏。
  - `adopt-skill` 优先合并至同范围既有纯 Skill 扩展包（自动保留上一版本），无匹配时才创建纯 Skill 扩展包（仅 `capabilities: ['skills']`，无代码入口、无权限提升）。
  - `revert-skill` 可一键回滚已合并的 Skill 版本或停用新建 Skill。

### 3. 低风险可回退策略试用
- `/api/v1/workbench/optimizations/:id/trial-start` 与 `trial-conclude`（或 `workbench_optimization_manage`）仅允许低影响、可回退参数类提案（`context_settings`、`model_params`、`bot_settings` 的非安全边界字段）；
- **严禁自动试用**人格修改（`persona_*`）、权限策略/硬预算（`chat_policy`）或数据共享开关。试用未改善时自动恢复配置快照。

### 4. 安全自更新与自动回退演练
- 独立于运行宿主的切换与回退脚本：`scripts/self-update.mjs`：
  ```powershell
  node scripts/self-update.mjs `
    --stable <稳定版目录> `
    --candidate <候选包目录> `
    --data <数据目录> `
    --backup-root <备份归档目录> `
    --health-url http://127.0.0.1:4177/api/v1/events/latest
  ```
- 切换前自动备份数据目录（复用 `scripts/backup.ts`）；若候选启动或健康检查失败，自动恢复上一可用稳定包，同时将故障期间写入的新数据目录完整保留到 `post-update-data-<stamp>` 供人工核对，不静默丢失新数据。未完成隔离演练前不建议开启无人值守自动更新。

---

## 四、当前测试边界与未在实网环境验收项（诚实标注）

以下能力已通过自动化单元/集成测试与本地隔离进程验证，但**尚未**在真实外部线上环境运行验收：
1. **真实第三方大模型 API 与外部公网搜索源**：动态空间搜索与日报生成测试使用本地可控测试站点/模拟模型验证；接入真实 Brave/SearXNG 与外部 API 密钥后的实际抓取效果与配额消耗需用户配置凭据后实测。
2. **真实跨夜/多天连续墙钟运行与关机后云端执行**：模拟时钟已验证滚动窗口重置、健康休眠零调用与自唤醒逻辑，但真实跨夜/多天常驻运行及系统睡眠恢复需在实际主机上持续观察（本机宿主设计不支持本机关机后云端代跑）。
3. **外部真实 GitHub 仓库 Webhook/线上 CI 联调与生产实例自动升级**：ETag 304 条件轮询已在本地 HTTP 桩验证，真实 GitHub 仓库令牌联调需由用户在授权项目中配置后启用；生产桌面包不自动覆盖，由用户按需切换。

---

## 五、v18 收尾修复与运行验收记录（2026-12-03）

### 1. 本轮实际修复与关键路径
- **P0 · CI 基线修复**（`test/v18-stage2-maintenance-entry.test.mjs`）：清理未使用的 `releaseBusyTurn`、`parentGoalId` 声明，并为 `beforeRoll` 补足滚动窗口恢复前后的用量增长断言。
- **P0 · 自主实验证据绑定与择优闭环**（`server/self-improve/experiments.ts`、`server/goals/index.ts`、`server/chat/system-turn.ts`、`server/self-improve/index.ts`、`server/chat/tools/workbench.ts`）：
  - 宿主根据目标配置与权威 `project_specs` 独立计算权威 `hostExpectedCriteriaDigest`（模型不能通过篡改、替换或省略 `criteriaDigest` 绕过固定标准）。
  - 实际运行路径接入 `evaluateCandidateExperiment` 与 `canRetryRejectedHypothesis`：要求候选结论绑定属于本项目/本目标的宿主实质证据（原生命令 `test_exit` / 交付核验 `delivery_check` 等）；无实质证据或仅读文件/写报告时降级为 `defer` + `adoptionStatus: 'unverified'`；区分评价结论与采用状态（无发布授权时最高标 `candidate_ready`，不覆盖稳定分支）；已否决假设仅在存在宿主可定位的新证据（真实事件、任务、规范变更等）时允许重评。
  - 低风险配置试用（`startLowRiskTrial` / `concludeLowRiskTrial`）：禁止后台仅凭裸 `improved: true` 无前后观察指标自动保留；记录 `appliedValues` 并在重启后可通过 `activeTrials` 找回；回滚时逐字段比对，**绝不覆盖用户在试用期间手动修改的配置**。
- **P0 · 长期维护预算语义与共享父额度**（`server/goals/index.ts`、`server/chat/system-turn.ts`）：
  - 区分长期维护未显式设定的累计限额（`cumulativeLimitsExplicit`）与用户显式硬限及旧数据兼容（无标记旧目标不静默放宽）；无累计硬限的长期维护突破原默认 30 轮/400 次/500 步上限，仅受周期滚动预算与单轮分段约束；显式累计硬限达到后不可由周期窗口重置解锁。
  - 新增 `evaluateGoalEffectiveBudget`、`recordGoalIncrementalUsage` 与同根 `rootBudgetLedgerKey` 局部串行调度：逐次调用实时校验与入账、结算只补差额（零双重记账/零漏记），共享剩余额度为 0 时直接拒绝 `spawnSubgoalFromMaintenance`（移除 `Math.max(1, ...)` 兜底）。
- **P1 · 动态空间部分交付与重启恢复区分**（`server/chat/system-turn.ts`）：
  - 修复正常路径「部分来源失败且零新增」被误标 `delivered_empty` 的缺陷，改为明确 `partial`；增加预期 `seedUrls` 未检查检测与执行期增量进度持久化（`phase: 'in_progress' | 'verified'`）。
  - 重启恢复严格区分三类场景：① 全部写入且宿主已核验、通知前崩溃 → 补完 `completed` 并仅补发一次通知；② 仅部分写入/来源未查完崩溃 → 标 `uncertain` + `partial`（`verifiedByHost: false`），通知明确告知未确认完整交付且支持幂等重跑补齐并保留用户收藏；③ 计划已暂停/修改 → 直接 `cancelled`，绝不以旧授权补写。
- **P1 · 事件部分消费与长期任务接续**（`server/db/nextgen.ts`、`server/automation/event-inbox.ts`、`server/goals/index.ts`）：
  - 为 `automation_event_inbox` 补充 `handoffRef` 字段并支持按 `eventIds` 部分确认；进入 `waiting_approval`、`budget_paused`、`blocked`、滚动预算冷却或失败时不再整批误 `ack`，未处理事件释放回 `pending`；防滚动冷却期无限自唤醒。
- **P1 · 经验学习日常召回闭环**（`server/self-improve/experience.ts`、`server/context/builder.ts`、`server/chat/index.ts`、`server/chat/subbot-runtime.ts`、`server/chat/system-turn.ts`、`server/chat/tools/workbench.ts`）：
  - 新增轻量 `recallExperiencesForTask`（支持中文 2-gram 相关性检索、严格项目隔离、区分未验证候选与已验证经验、防重复标题堆积与疑似密钥写入拦截），并接入主聊、小毛球与后台目标/自动任务上下文。

### 2. 本地验证结果
- `npm.cmd run check`：通过（0 错误）
- `npm.cmd run check:unused`：通过（85 个 JS/CJS/MJS 文件 + TypeScript 源码 0 告警）
- `npm.cmd run format:check`：通过
- `node --test test/v18-stage1-dynamic-space.test.mjs test/v18-stage2-maintenance-entry.test.mjs test/v18-stage3-iteration-growth.test.mjs`：14/14 通过
- `npm.cmd test`：200/201 通过（0 失败，1 跳过）
- `npm.cmd run test:e2e`：37/37 通过（Playwright Chromium）
- Windows 桌面独立候选包打包与隔离烟测：`MAOQIU_PACKAGE_OUT=E:\xiaomaoqiu-v18-candidate npm.cmd run package:desktop` 成功构建 `Xiaomaoqiu-win32-x64`（含 `agent-manager.exe` 与许可文件），隔离临时数据目录启动核验主聊/空间/自动化/经验/配置/连接器端点均通过，未覆盖现有 `dist/Xiaomaoqiu-win32-x64` 与生产 `data/`。

### 3. 可投入使用结论与切换/回退路径
- **结论**：本轮已闭合所有 P0/P1 运行缺口，核心代码与回归测试全部绿灯，**可投入日常实际使用**（真实外部模型 API、Brave/SearXNG 搜索源及 GitHub 仓库凭据需用户按需配置）。
- **候选包与回退**：临时候选包位于 `E:\xiaomaoqiu-v18-candidate\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`。如需更新默认 `dist/Xiaomaoqiu-win32-x64`，先从系统托盘退出旧版工作台，运行 `npm.cmd run package:desktop`（会自动将旧包归档至 `backups/desktop-packages/` 以便随时回退，数据备份可用 `npm.cmd run backup` 或 `scripts/self-update.mjs`）。
