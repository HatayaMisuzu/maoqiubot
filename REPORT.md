# 毛球 Bot v12 后续修复执行报告

本轮按 `maoqiubot_v12_followup_execution.txt` 的 F01–F05 执行。本地 `main` 从 `df5ec30` 快进到 `origin/main` 的 `73112e03d3272bda951b55b13622268c358a9a9b`，与审查基线一致，同步前工作区干净。

## 修复与回归

| 项目 | 根因与修复 | 回归证据 |
| --- | --- | --- |
| F01 · 已修复 | 暂停原来只取消排队 job。`server/goals/index.ts` 现在在同一个 SQLite 事务中结束未开始的 job 和 iteration，并同步关联计划。启动和恢复收尾旧版取消 job 留下的排队孤儿。轮次编号递增，执行预算只计实际开始的轮次。用户修改、暂停或停止后，旧轮次只结算已经发生的用量，无法覆盖新版本。 | `goal-lifecycle-followup` 覆盖相同时钟多次暂停恢复、旧库孤儿、迟到结果幂等结算、过期关联计划回滚、等待并接收指定 Bot 运行的结果。`audit-budget-guards` 和 `audit-backup-recovery` 检查停止结算与重启保护。 |
| F02 · 已修复 | `server/goals/evidence.ts` 接入可选的 `acceptanceChecks`。目标验收逐项核对授权路径、匹配命令的真实退出码或结构化指标，继续接受合法的所有者核对。目标和交接回执显示客观核验、用户确认、模型评估和待核对。 | `goal-objective-acceptance` 实际运行 Node 测试及指标命令，再通过受控 Codex 通知走真实宿主入库及验收链路。另测真实文件、错误路径、阈值不达标、伪造与他目标引用。浏览器回归覆盖真实文件自动完成及原 R05 虚构测试回执拦截。 |
| F03 · 已修复 | `server/goals/index.ts` 依据可信证据的稳定身份、内容版本和历史轮次比较变化。重复读取、重复回执、自报进展及单纯委派无法重置计数。新阶段可获得一次有界探索机会。工作 Bot 运行期间保持等待，匹配的实际回执才唤醒。 | `goal-lifecycle-followup` 验证重读相同内容、自报进展、证据从摘要淘汰、真实文件变化、无进展阈值及指定依赖唤醒。`goal-engine` 保留交接、预算和 Watch 条件触发回归。 |
| F04 · 已修复 | `server/chat/system-turn.ts`、`server/chat/turn-operation.ts` 以真实时钟和 `AbortController` 覆盖后台轮次，传递给模型、工具与检索。取消后在有限时间内结算已发出的调用。未确认结束的外部操作保留待核对原因，迟到的模型或工具结果无法继续旧轮次。 | `system-turn-timeout` 覆盖两种后台轮次、忽略信号、迟到返回、主动停止、服务关闭及本地 HTTP 响应流断开。Windows 实测本机 Codex 进程取消和 RPC 断线后的后代进程清理。 |
| F05 · 已修复 | `server/automation/` 共用创建与编辑校验。编辑会应用 `maxQueued`，更换类型时要求对应配置，计算新的触发时间，并在同一事务内取消旧版本排队工作。正在运行的旧版本保留实际用量和执行结果，无法按新配置续跑。`web-demo/automation.js` 保留未编辑的触发字段，并提供排队上限。 | `automation-schedule-edit`、`automation-engine`、`audit-plugin-schedule` 覆盖各种触发器、预算、拒绝非法输入、并发回执及关联目标。保留提醒与 Agent 双向切换的浏览器测试。 |

## 兼容性与运行行为

- SQLite v13 为目标和交接增加默认空数组字段。既有 `acceptanceCriteria` 保持字符串数组，无结构化规则的旧条件仍须匹配所有者审阅。用户可为明确条件补充规则。主动授权的主观评估单独显示来源。
- 同一轮需要同时满足全部必需条件。宿主只采纳已授权工作目录、原始运行与适用目标关联的证据。原生测试按实际命令与退出码核对，指标只保留规则指定的有限数值字段。文件存在及可读性需要宿主实际核对。没有列出验收条件的观察目标可以用实际触发记录支撑完成。
- 取消排队工作时保留历史和原因。已启动的工作由现有取消机制处理，已经发出的调用照常记账。恢复关联计划失败会返回具体原因并回滚。单次计划过期或曾执行的轮次需先核对，恢复操作不会重放它们。
- 独立复核发现了同一任务接续时的回执归属、长文本尾部变化、摘要淘汰后重复证据回流，以及暂停期间依赖完成后的 Watch 恢复问题。修复使用每个原生运行的宿主命令来源、完整文件摘要、历史轮次的最后证据版本及精确依赖运行。
- 接手后的真实模型烟测记录还暴露了 provider 协议问题：主聊天的 `decision.json` 不允许持续目标返回 `propose_complete` 等动作。现在仅目标调用通过 `Generation.decisionMode='goal'` 使用独立 `goal-decision.json`，本机 Codex 与兼容 HTTP 的结构化输出路径一致支持目标动作和授权评估，主聊天协议不变。桌面资源白名单已纳入新文件，并以实际 HTTP 请求和完整 worker 链路回归。
- 修正 `test/workbench.test.mjs` 的旧库模拟：降回 v8 前移除 v13 新增验收列，避免对现库仅降低版本号造成重复迁移报错。没有放宽实际迁移或删去原有授权回归断言。

## 验证记录

本轮在 Windows 11 x64（10.0.22631）、Node.js `v22.22.3`、npm `12.0.2` 上执行。沿用当前锁文件和已有依赖，未升级依赖。仓库没有通用 `build` 脚本，实际使用桌面构建和打包命令。

| 检查 | 实际结果 |
| --- | --- |
| `npm.cmd run check` | 退出码 0。最终目标 schema 配套修改后通过。 |
| `npm.cmd run check:unused` | 退出码 0，检查 67 个 JS/CJS/MJS 文件及 TypeScript 源码。 |
| `npm.cmd test` | 退出码 0；161 项，160 通过、0 失败、1 跳过。跳过的是仅适用 POSIX 的真实 EPIPE/SIGTERM 进程组测试；Windows 专用 RPC 进程树清理测试实际通过。 |
| `npm.cmd run test:e2e` | 退出码 0；31/31 通过，包含客观文件验收成功、虚构证据拒绝和提醒/Agent 双向切换。上一轮曾有一次 Chromium `Target crashed`（30 通过、1 失败），接手重跑标准命令后全部通过，未弱化断言或增加自动重试。 |
| `node --test test/goal-provider-schema.test.mjs` | 退出码 0；6/6 通过。覆盖目标严格 schema、四种协议的真实本机 HTTP 请求、实际文件读取和授权模型评估在最后允许轮次内完成。HTTP 模型响应为受控夹具，不冒充线上模型。 |
| F05 及相关状态/预算定向回归 | 退出码 0；`automation-engine`、`automation-schedule-edit`、`audit-plugin-schedule`、`audit-budget-guards`、`goal-lifecycle-followup` 合并 26/26 通过。 |
| F04 定向回归 | 退出码 0；`system-turn-timeout` 8/8 通过，包含真实本机 HTTP SSE 连接关闭。 |
| 客观验收、超时与打包配套回归 | 退出码 0；`package-desktop`、`goal-objective-acceptance`、`system-turn-timeout` 合并 20/20 通过。 |
| `npm.cmd audit --json` | 退出码 0；当前 npm audit 返回 0 条漏洞。结果针对当前 npm 依赖树，不代表外接 Agent 的完整 Rust 依赖审计。 |
| `npm.cmd run build:agent-manager` | 退出码 1；前端构建成功，Rust 阶段因 `spawnSync cargo ENOENT` 失败。当前环境未找到 Cargo。本轮没有修改其上游版本或补丁，完整桌面包沿用现有的 2026-11-29 原生组件及许可证文件，不声称已重新编译原生组件。 |
| `npm.cmd run package:desktop` | 退出码 0；生成最新完整 `dist/Xiaomaoqiu-win32-x64/`，包含主程序、运行时和 Agent 管理组件，新目标 schema 已随运行时打包。原包自动留档到 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261130-225247`。 |
| 真实 Windows 桌面包 UI 烟测 | 通过。22:53:56 启动真实新包，使用隔离 profile/data/connector 配置，以实际 UI 点击检查主会话、Agent 设置、执行实例/工作区及自动化中心；控制台 0 错误、0 警告。调用 Electron `app.quit()` 正常退出，22:57:25 确认观察到的 5 个主/子进程全部结束。截图、快照及进程证据见 `build/v12-validation/desktop-smoke-20261130-225352/SMOKE.md`。空实例配置仅证明桌面连接器进程启动，没有验证真实工作 Bot 握手或任务。 |
| 真实本机 Codex 目标烟测 | 退出码 1，未完成。通过真实 API 创建目标并暂停/恢复后，本机 provider 返回认证失败；`codex login status` 为 `Not logged in`。没有伪造线上通过结果，没有更改账号、凭据或供应商设置。前次在线烟测也未完成，正是该次记录暴露了目标动作 schema 缺失。 |

本地详细日志位于忽略目录 `build/v12-validation/`，不提交运行数据、令牌或构建产物。

## 独立复核与交付边界

- 接手后分别对 F01–F03 证据/进展/状态、F04 真实取消链路、F05 编辑参数和生命周期进行了独立反例复核。除上述目标输出协议缺陷外，未发现新的有证据阻塞问题。复核结论结合实际定向测试，不能替代真实外部服务验证。
- 已完成 F01–F05 的代码与受控回归；真实外部 Codex 目标完成烟测受未登录阻塞，原生管理组件重编译受 Cargo 缺失阻塞。第三方付费 API、跨机器 LAN 和数小时/隔夜持续运行未验证，不能据此宣称全部外部环境已经可用。
- 超时能终止本地等待和可取消的客户端请求；远端服务是否已经停止计算不能仅靠本地 abort 证明，相关未确认操作仍按不确定状态和未知用量保守记录。
- 桌面烟测另观察到上下文面板的最近压缩状态出现字面 `null`，本轮未修改该显示位置。此项不阻塞 F01–F05，作为后续 UI 修正记录；本次也未验证原生 Agent 管理窗口。
- 本轮按原始任务的明确授权提交并推送 `main`；最终提交 SHA 与远端核对结果见交付消息和 `git log -1`。本报告与相应代码一起提交，避免在报告内写入自引用的提交号。
