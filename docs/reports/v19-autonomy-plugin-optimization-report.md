# 小毛球 Bot v19 综合优化与大规模插件架构验收报告（2026-12-04）

本报告记录 2026-12-04 针对小毛球工作台（`E:\xiaomaoqiu`）落地的两大核心升级：**大规模插件按需加载与受控后台授权体系**，以及**高自主默认授权、执行可靠性、通用动态空间、范围化停止与宿主调度故障隔离**。

---

## 一、默认高自主授权与安全迁移/回滚

### 1. 默认策略变化（新装）
- 新装默认采用高自主预设 `authorizationPreset: 'project_autonomous'`（见 `server/chat/tools/shared.ts`）：
  - 主聊内部低风险例行写操作（创建/整理项目、空间/集合结构、项目规范、小毛球创建与委派、交付物草稿与更新、定时计划与目标管理、毛球之家资料写入）默认自主推进，无需逐项弹窗审批。
  - **高风险操作始终维持真实审批拦截**（`isHighRiskApprovalTool`）：代码插件安装/激活/回退、删除数据/小毛球/待办/目标/计划、修改权限策略/数据外传/模型配置、注册本机目录、未预授权外部副作用调用等均不可被自动豁免。
  - 默认单轮软预算提升至 `softStepLimit = 25`（硬限 120），并同步保留可追踪账本。
- 新建小毛球默认具备实用工作权限（`server/subbots/index.ts`）：
  - 默认 `allowHomeWrite: true`、`allowedPlugins: ['web']`，包含项目内读写/交付物/集合入库/计划查看等常规工具，并自动输出 `capabilitySummary` 便于核对。

### 2. 旧实例安全幂等迁移与一键回滚
- 接口：`POST /api/v1/chat/policy/migrate` 与 `POST /api/v1/chat/policy/rollback`（限本机所有者）。
- 仅当现有 `chat-policy.json` 完全等于旧版保守默认值（`isLegacyDefaultChatPolicy`）时才自动升级至高自主预设，并写入带原始快照的备份记录（`chat-policy.legacy-backup.json`）；**若用户曾自定义收紧任意策略项，严格保留用户原限制并标记 `legacyPolicyConflict: true`**，绝不静默放宽。
- 随时可调用 `/api/v1/chat/policy/rollback` 完整恢复迁移前快照。

---

## 二、大规模插件按需架构与基准数据

### 1. 核心架构改动
- **四态分离**：区分已安装/已启用（`enabled`）/已授权（`backgroundGrants` / MCP 授权）/运行态（`runtimeState: 'disabled' | 'stopped' | 'starting' | 'running' | 'idle' | 'error'`）。
- **按需工具发现与预算控制**（`server/chat/tools.ts`）：
  - 移除无条件全量注入已授权插件工具，按意图分级精选直出工具并施加硬上限（`maxDirect = 24`、`maxSchemaChars = 18000`），支持中英同义扩展与 `tool_catalog_search`（分页/分类/插件过滤）+ `tool_schema_read` 按需检出目录末端工具。
- **验证目录缓存 + 懒启动 + 单飞并发 + 空闲休眠**（`server/plugins/host.ts`、`server/plugins/mcp.ts`）：
  - 启用外部插件/MCP 时仅持久化校验通过的工具/Skill 目录缓存，宿主启动阶段 **0 个外部 JS worker / MCP 常驻子进程**；
  - 首次调用通过 `ensureLive()` 单飞启动（并发调用共享同一启动 Promise，不重复拉起 worker），空闲超时后自动休眠释放进程并保留目录，下次调用无缝重唤醒。
- **持久后台与小毛球预授权**：
  - 支持 `grant_background` / `revoke_background`（按工具、项目范围、过期时间与包 SHA-256 摘要绑定）以及 MCP `allowBackground` / `allowSubbots` / `autoApproveReads`，版本变化或撤权即刻失效。
- **敏感环境变量剥离**：
  - `sanitizedPluginEnvironment()`（`server/plugins/sandbox-client.ts`）从外部 JS worker 进程环境剥离匹配 `API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|AUTH_HEADER|COOKIE` 及 `MAOQIU_PLUGIN_KEY_*` 等敏感变量。
- **应急停用**：启动时设置 `MAOQIU_SAFE_PLUGINS=1` 可暂停全部外部扩展与 MCP。

### 2. 规模基准实测（`test/v19-plugin-scale-benchmark.test.mjs`）
测试环境：Windows x64 · Node `v22.22.3` · 真实 `startServer` 与外部声明式 + 可执行 JS worker 混合插件：

| 规模档位 | 已授权总工具数 | 全量 Schema 字符数 | 日常对话实际暴露工具数 | 日常对话实际 Schema 字符数 | 暴露插件工具数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 小规模（5 插件） | 99 | 34,473 | 11 | 3,101 | 0 |
| 中规模（35 插件） | 189 | 61,293 | 11 | 3,101 | 0 |
| 百插件级（95 插件） | 369 | 114,933 | 11 | 3,101 | 0 |

- **95 插件宿主重启就绪耗时**：`619 ms`（启动后活跃外部 JS worker 数：`0`）
- **外部 JS 插件懒启动冷调用延迟**：`132 ms`；**热调用延迟**：`36 ms`
- **结论**：日常对话工具数与 Schema 字节数在 5 → 35 → 95 插件扩展过程中保持**常量级（O(1)）**，彻底消除随插件增多导致的上下文线性膨胀与启动阻塞。

---

## 三、执行可靠性、Web 两层诊断、通用空间与宿主故障隔离

1. **拒绝 ≠ 取消 & 审批防过期**（`server/chat/approval.ts`、`server/chat/index.ts`）：
   - 拒绝单项高风险审批默认仅拒绝对该操作的执行并把结构化拒绝回执交回主聊继续推进其他独立工作（除非显式 `cancelTurn: true`）；前端审批卡片拆分为「拒绝本项（继续其他工作）」与「拒绝并取消本轮」。
   - 捕获关联 `subbots` / `goals` / `automation_schedules` 的 `revision`；等待期对象版本变化时旧审批自动失效（HTTP 409）且绝不执行。
2. **错误分级与空转阻断**（`server/chat/execution-guard.ts`、`server/chat/index.ts`）：
   - 移除「连续 3 次任意工具失败即终止整轮」的机械规则，改为按可修复参数错误、缺失外部依赖、重复空结果/回执重放分类评估；严格区分真实执行 `actualExecutions` 与回执重放 `receiptReplays`，并对任何终态及重启恢复清除 `inFlight=NULL`。
   - 修复 `plugin_review` / `plugin_source_read` 版本槽位解析，支持 `current | pending | previous` 及唯一匹配 semver，并给出可操作报错。
3. **内置 `web` 默认启用与两层能力诊断**（`server/plugins/host.ts`）：
   - 新装默认启用内置 `web`（若用户显式停用则持久化 `explicitlyDisabled: true` 跨重启保留）。
   - `webDiagnostics` 诚实区分 `readReady`（公开网页读取）与 `searchReady`（需配置 Brave `keyEnv` 或 SearXNG `endpoint`），避免「未配搜索却假报完整联网可用」。
4. **跨项目路由、通用动态空间、验收后激活计划与范围化停止**（`server/chat/tools/home-memory.ts`、`server/automation/index.ts`、`server/goals/index.ts`、`server/tasks/stop-scope.ts`）：
   - 个人主聊支持跨项目直达 `home_get` / `home_dynamic_space_setup` / `project_spec_manage` / `goal_manage` / `automation_manage` / `project_work_stop` 等工具。
   - `home_dynamic_space_setup` 支持 `template: 'generic' | 'research' | 'tracker' | 'deals'` 与自定义 `fields`/`views`/`protectedFields`，不再强塞优惠券字段；支持 `createSchedule: false`、`deferSchedule: true` / `deferUntilGoalAccepted`，仅在首轮目标完成验收后激活后续周期计划。
   - `stopScopeWork`（`project_work_stop` / `POST /api/v1/work/stop`）按项目/目标/计划/任务范围停止关联调度、运行与排队 job，完整保留数据并二次回查 DB 返回 `verifiedClear`。
5. **模型切换安全校验**（`server/chat/model-settings.ts`）：
   - `select` 在写入 `activeId` 前校验模型存在、启用、协议合法及 `keyEnv` 就绪；缺失时直接拒绝并保留原活动模型；对缺 `keyEnv` 非活动模型执行 `discover` 不发网络请求且不改动 `activeId`。
6. **宿主调度故障隔离、结构化诊断与登录 ticket 保护**（`server/runtime-diagnostics.ts`、`server/index.ts`、`server/api/nodes.ts`、`scripts/local.ts`）：
   - 500ms 主调度循环各 worker、HTTP 触发 tick 与 `nodes.ts` 30s 定时器均接入同步/异步故障隔离、错误聚合退避与 `fatal_db` 分类；`GET /api/v1/diagnostics/runtime` 暴露 worker 健康摘要与轮转脱敏日志路径（`<dataDir>/diagnostics/runtime.log`）。
   - 独立启动脚本不再向 stdout/stderr 打印 `/login?ticket=...`，改为写入权限受限的 `<dataDir>/login-ticket.local.json`（`0600`），成功登录后自动清理，并支持 `POST /api/v1/auth/rotate-ticket` 轮换。

---

## 四、剩余安全边界与下一阶段扩展包接口

1. **外部可执行 JS 扩展安全边界**：
   - 当前外部 JS 插件运行在独立 Node 工作子进程中，已具备**进程崩溃/超时故障隔离**与**敏感环境变量剥离**，并要求 SHA-256 摘要审查；
   - **但仍与工作台共享当前操作系统用户的文件与网络权限，不等同于 OS 级容器/沙箱隔离**。生产中仅应启用来源可信且经所有者审查摘要的扩展，必要时可使用 `MAOQIU_SAFE_PLUGINS=1` 全局暂停。
2. **下一阶段默认扩展包契约预留**：
   - 本轮不批量开发 Computer / Filesystem / Terminal / Extension / Monitor / Research 外部插件包；上述扩展后续接入时，可直接复用本轮已落地的 `plugin.json` 目录缓存、`runtimeState` 懒启动与空闲休眠、`backgroundGrants` 摘要绑定预授权、以及 `tool_catalog_search` / `tool_schema_read` 按需发现接口，无需改动宿主核心调度。
