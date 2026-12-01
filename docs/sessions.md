# 会话、原生连接器与 Bot 设置

## 用工作台聊天

点击小毛球打开固定主聊。个人主聊使用同一身份和人格，切换执行模型不会换话题。侧聊保存独立消息。想从某次讨论接着聊，可以选中原话，点分享并选择新会话。分享只保存一份带来源的资料；下次明确发送消息时才交给目标 Bot。工作台右上角工具栏与 `Ctrl+K` 快速切换、`Ctrl+I` 上下文面板可快速在联系人、话题与监控视图间跳转。

选择联系人后只看该 Bot 的会话。空白新聊在首次发送时创建；从任务卡进入已有工作话题可以接管同一任务。使用原生历史入口读取工作台外产生的原生消息，离线时仍可查看工作台已经收到的内容。原生历史页展示用户与 Agent 的文本，省略原生命令输出和工具调用。

在工作 Bot 设置中修改名称、自然语言描述、启用状态、直聊、委派以及允许的项目。显示名称可重名，连接器以实例身份路由。项目允许列表为空数组表示没有获准项目，设为 `null` 则沿用既有项目映射。仅限指定项目的 Bot 不能通过个人话题使用。在「主聊模型」保存外部模型后，可将它注册为独立 API 工作 Bot；默认打开直聊，主动委派须另行开启。底层外部模型被停用或删除时，对应 API 工作 Bot 会实时呈现为离线状态。

小毛球可按描述、真实能力、任务、项目和已绑定会话选择工作 Bot。主聊工具权限中的普通路由开关允许复用已经授予的执行范围。工作区映射默认只关联位置，不授予工作 Bot 读取毛球之家资料的权利。从个人主聊选择另一个项目时，原话附件与显式资料不会自动跨范围跟随。只有已有授权目录才参与目录操作；登记现有目录会复用真实路径。新目录上尚无已登记实例时，需要在「Agent 设置 → 执行实例与工作区」中登记对应实例才能在该处运行（桌面端支持完整配置管理，浏览器模式在「Bot 监控」提供只读监控与用量查看）。两个节点同名目录的文件各自保存在本机。

## 会话与数据

工作台主库 SQLite 当前为版本 15（`workbench.sqlite`），连接器本地库为版本 2。
- **v11**：保存原生话题的来源范围 `threads.nativeRuntimeScopeId`。
- **v12**：新增结构化上下文分段与压缩表（`context_segments`、`context_compaction_jobs`、`context_runs`）、增量历史检索索引与可选向量表（`history_index_entries`、`history_fts`、`history_embeddings`）、后台记忆整理游标与来源表（`dreaming_state`、`memory_candidate_meta`）、自动计划与触发记录表（`automation_schedules`、`automation_occurrences`）以及持续目标与跨上下文接力表（`goals`、`goal_iterations`、`goal_handoffs`），并在 `chat_jobs` 增加 `payload` 字段以隔离后台系统轮次（`automation_turn` / `goal_turn`）。
- **v13 / v14**：演进自我改进与统一观测/配置持久化表。
- **v15**：新增多 Bot 与协作表，包括内部小毛球（`subbots`）、项目小组与成员（`bot_teams`、`bot_team_members`）、项目权威共享规范及修订历史（`project_specs`、`project_spec_revisions`）、严格隔离的 Bot 工作记忆及修订（`bot_memories`、`bot_memory_revisions`）、有向无环任务依赖（`task_dependencies`）、结构化 Bot 内部通信（`bot_messages`）与真实交付物记录（`deliverables`）；同时为 `tasks` 增加 `teamId`、`executorBotId`、`specSnapshot`、`supervisionState`，为 `automation_schedules` 增加 `executorBotId`、`pausedReason`，为 `goals` 增加 `executorBotId`、`teamId`、`pausedReason`。旧数据迁移时自动兼容已有主聊、历史、原生绑定、自动化与目标（旧自动化/目标默认执行者为 `main`）。

Codex 旧绑定只在原连接器保存了匹配的实例、工作区、会话和身份记录时补录来源范围。缺少证据的旧绑定标为待核对，保留工作台消息，可建立替代话题。已有项目话题保持项目边界。唯一索引保证重复启动只得到一个主聊。所有者可以对选定个人侧聊调用 `setMain` 并提供原主聊 ID 与明确确认，原来的话题保留为侧聊。内部小毛球使用逻辑节点 `@subbot`、适配器 `subbot` 与 `sub-...` 实例 ID，在独立 `threads`（`kind = 'side'`）中直聊或执行任务，其上下文检索与工作记忆严格按 `instanceId` 隔离。

重置上下文会更新该话题的消息边界。时间线与导出仍能看到旧原文，模型检索和摘要从新边界开始。个人/项目历史、外部模型分享开关及附件权限限制跨聊检索。消息删除后清除相应消息内容、待确认记忆与旧摘要，重新生成上下文。已经确认的长期记忆可在毛球之家单独修订。

归档会话可恢复。原生归档的提交响应含 `scope: "native_pending"`，以命令及原生回执为准。工作台本地操作返回 `scope: "workbench"`。运行中本地归档保留回执通道。最近删除支持恢复；永久清理前可查看受影响的任务、运行、挂起操作与分享数。仍在执行、待核对或有挂起输入时拒绝永久清理。清理（状态进入 `purged`）范围是本地聊天缓存。独立任务与交付、分享快照、长期记忆、外部原生数据、备份和导出副本分别管理。

工作 Bot 的回收站列出已清理缓存（`purged`）且仍保留原生绑定（`nativeReleased = 0`）的话题。可以在这里显式执行 `releaseNative` 解除工作台绑定。收到节点回执后，原生目录会在原实例、账号和项目范围内重新显示该会话。重新导入会建立新的工作台话题，并可能显示原生端仍保存的历史。清理过的工作台话题无法恢复。原生删除（`deleteNative`）是回收站中另一个操作，由适配器声明是否支持。安全解绑需要更新后的连接器。节点离线或操作待核对时，暂时不能重新导入。

新话题的草稿按 Bot 和项目范围独立保留。切换范围时，原草稿的正文、附件和引用留在原范围。首次发送时才创建话题。如果创建响应丢失，可以在原范围重试同一条消息，工作台会用原请求确认结果。

分享支持已经可见且获准的聊天正文与附件。工具结果、内部通信及含复合引用的消息不进入快照。跨项目转移由本机所有者预览并确认，限用户原文和目标仍有权访问的附件。模型工具始终在本身可读范围内操作。

## 原生能力矩阵

| 后端 | 会话权威 | 目录和历史 | 生命周期与执行 |
| --- | --- | --- | --- |
| 本机 Codex App Server | 原生 thread ID | 按账号、profile、cwd 核对目录；绑定后可读原生文本分页 | start/resume、turn、steer/interrupt，以及运行时探测到的 fork/archive/unarchive |
| DSH / ACP v1 | ACP session ID | 只在握手声明 list 时查询对应 cwd 的分页目录；没有只读完整消息回放时显示工作台缓存 | new、声明的 resume/load、prompt、cancel；fork/delete 只按握手声明开放 |
| Hermes / ACP v1 | ACP session ID | 按 Hermes profile 和当前工作区查询目录，显示工作台收到的消息 | new、prompt、cancel 和权限答复；导入及重连通过目录核查后 load，fork 按握手声明开放 |
| 独立 API 工作 Bot | 工作台本地话题与消息 | 本地分页；当前请求和获准的近期历史送到选定模型 | 复用模型配置，强制非流式单次请求收集完整 token 用量并支持取消；底层模型停用或缺失时动态标记离线；没有原生工作目录、会话 ID 或内部工具 |
| 内部小毛球 (`subbot`) | 工作台本地话题、隔离工作记忆与共享项目规范 | 本地分页 + 按 `instanceId` 隔离的历史检索与 `bot_memories` | 复用主聊模型（动态继承）或显式指定外部模型；支持有界并行多步工具循环、按需工具发现、在途撤权、重启 `uncertain` 恢复与绑定自动化/持续目标；无原生客户端目录 |
| 旧连接器 | 非 Codex 实例沿用原有绑定 | 未声明的新能力视为不可用 | Codex 须升级至支持原生范围核验的连接器 |

Codex 通过官方 stdio 接口探测能力和核对原生身份。在「Agent 设置 → Codex 供应商」可切换 `official`（官方 ChatGPT 登录）与 `native`（跟随本机供应商），并查看只读配置摘要。相同模式和有效身份重复应用时保留当前连接。切换涉及原生绑定时需确认，范围包含本地缓存已经清理且尚未解除的绑定。活跃旧话题归档，其他话题保留原状态，旧会话 ID 和本地记录继续留在来源范围内。切回旧账号后，已失效话题仍可查看工作台消息和创建替代话题。已经清理缓存的话题仅在原身份和本地映射均核对后可解除绑定。

关闭「外接 Agent 管理」后，桌面端会核对 `native` 模式的身份变化。无受影响的绑定和待核对操作时可以应用新身份并重连。有绑定时可在「Agent 设置」确认影响范围并应用；确认前 Codex 保持受保护状态。原生目录支持不等于外部客户端已经释放写入占用。ACP 的 list 与 delete 由协议握手字段声明，fork 属于需要单独协商的扩展。[ACP 目录](https://agentclientprotocol.com/protocol/v1/session-list) · [ACP 删除语义](https://agentclientprotocol.com/protocol/v1/session-delete) · [ACP fork 草案](https://agentclientprotocol.com/rfds/session-fork)

工作台联系人下可搜索会话和查看原生目录。原生目录按实例、工作区、账号/profile 读取，已绑定或待导入的会话只在原项目及实例显示。原生历史保留本次页面会话中已读取的分页内容和读取时间，掉线时显示为缓存。Codex 可按需从 App Server 查询额度窗口，DSH/Hermes 提示在原生客户端查看官方订阅额度并在工作台「Agent 设置」（浏览器为「Bot 监控」）统一查看运行状态与任务用量。[Codex App Server](https://learn.chatgpt.com/docs/app-server)

## 并行工作与独立工作区

同一连接器内，指向同一个真实路径的运行和原生会话写操作依次进入队列。运行中可以停止，已经进队但尚未提交的提示也可以撤回。独立目录可以并行。SQLite 记录命令、绑定和回执，节点中断后已提交且无法核对的提示保留「送达待核对」。

仅本机桌面托管配置可在「Agent 设置 → 执行实例与工作区 → 新建 Git 工作树」使用。来源实例须配置在仓库根目录。选择原仓库以外的父目录并提供新实例 ID，将创建 `maoqiu/<实例 ID>`，记录新路径、基准提交以及来源实例。新实例沿用原生 profile 与来源 Bot 的启用、直聊、委派和项目范围设置。测试连接后在毛球之家绑定所需项目，项目资料授权由现有界面单独确认。新任务选择新实例，旧任务仍指向原有实例。普通目录可以继续直接作为工作区。清理前先检查工作树状态和未合并提交，再通过 Git 管理。[Git Worktree](https://git-scm.com/docs/git-worktree)

## HTTP / 节点协议

下列路径使用 `/api/v1` 前缀，写请求可以提供稳定的顶层 `requestId`。来源与工作话题关联到任务，运行和命令保持各自的 ID。

| 请求 | 用途 |
| --- | --- |
| GET /threads/main | 返回固定主聊行 |
| GET /threads?instanceId=…&state=active&limit=40&offset=0 | 按 Bot、状态、最近活动分页。可用 `q` 搜索标题，`projectId` 过滤项目（空值查个人会话） |
| POST /threads | 无首条消息时沿用原有建话题接口。携带 `firstMessage` 时，在同一事务创建话题、保存消息并返回 `{thread,receipt}` |
| GET /threads/:id/messages、GET /threads/:id/export | 分页工作台时间线与导出可见文本 |
| GET /threads/:id/native?before=… | 已绑定原生文本历史，返回 `items`、`nextBefore`、`source`、`fetchedAt`。实例无能力或离线时返回错误 |
| GET 或 POST /instances/:id/sessions | 本机所有者按 `projectId` 查询及导入；目录支持 `cursor`，导入需要 `sessionImport` 能力 |
| GET /instances/:id/usage | 本机所有者按需读取官方额度，未知时返回空窗口 |
| GET /agent-monitor?days=30 | 本机所有者读取全部工作 Bot 状态、活跃/待核对/异常 run 与 prepare 计数及最近可用量统计 |
| POST /threads/:id/share | 可选 `messageIds`，指定 `targetThreadId` 或 `newThread`。预览用 `preview:true`，跨范围提交另带 `confirmCrossProject:true` |
| GET /threads/:id/impact、POST /threads/:id/lifecycle | 查影响，执行 rename/archive/restore/delete/purge/reset/deleteMessage/fork/setMain；`purge` 需先软删并明确确认，`setMain` 须在个人侧聊提供原主聊 ID 与确认 |
| POST /threads/:id/lifecycle，action=releaseNative / deleteNative | `releaseNative` 在话题已 `purged` 时显式释放工作台绑定；`deleteNative` 仅能力支持时可用，需先软删、提供实际 sessionId 和 confirm=true，并核对所有关联运行 |
| POST /threads/:id/lifecycle，action=markInvalid/replaceNative | 人工核对失效原因和原生 ID，保留旧绑定及替代关系。在替代话题首次发言时才启动运行 |
| GET 或 POST /instances/:id/settings | 读取或持久化用户覆盖配置；重连不会清除 |
| POST /instances/api | 从已有外部模型 ID 幂等注册工作 Bot；模型访问凭据仍使用原有本机配置 |
| POST /tasks | 支持新建任务、指定已有工作话题或精确继续 taskId，可保存 routeReason |
| POST /chat/continue | 本机所有者在当前策略硬限内恢复 budget_paused 的同一 messageId，保留已经使用的次数与工具结果 |
| GET 或 POST /threads/:id/budget | 设置小毛球会话的 `toolBudget: {softLimit,hardLimit}`，用 null 恢复继承。发送消息时可在请求中带 `toolBudget` 覆盖单轮 |
| GET /threads/:id/context、POST /threads/:id/context/compact、POST /threads/:id/context/retrieve、POST /threads/:id/context/rebuild-index | 查询会话上下文预算/分段/最近一次构建可观测记录；触发手动压缩（也可在主聊输入 `/compact`）；按当前授权执行混合历史检索；重建派生检索索引 |
| GET 或 POST /context/settings、GET 或 POST /context/dreaming | 读取或保存 `context-settings.json`（预算、压缩阈值、混合召回、可选 Embedding 与后台整理开关）；查看或手动触发后台记忆整理 |
| GET /automations、GET/POST/PATCH/DELETE /schedules、POST /schedules/:id/{pause,resume,cancel,run_now}、GET /schedules/:id/occurrences | 聚合列出持续目标、自动计划与传统提醒；管理五类自动计划（`once`/`cron`/`interval`/`condition`/`event`）及执行记录，支持 `expectedRevision` 并发保护 |
| GET/POST/PATCH/DELETE /goals、GET /goals/:id、POST /goals/:id/{pause,resume,stop,wake} | 创建、查看详情（含迭代历史、已核对证据、跨上下文 Handoff 与关联工作任务）并控制 `goal`/`iteration`/`watch` 持续目标；支持 `executorBotId` 与 `teamId` 绑定 |
| GET/POST /subbots、GET/PATCH /subbots/:id、GET /subbots/:id/impact、POST /subbots/:id/lifecycle | 管理内部小毛球（创建、查看、配置、`pause`/`resume`/`archive`/`restore`/`delete`/`purge_data`）；`delete` 需先归档且 `confirm:true`，`purge_data` 单独确认并保留独立交付物 |
| GET/POST/PATCH/DELETE /subbots/:id/memories | 管理该小毛球按项目/个人范围严格隔离的工作记忆（拒存敏感凭据，支持版本历史） |
| GET/POST /projects/:id/specs、GET/PATCH /specs/:id | 管理项目权威共享规范及修订历史（归档用 `PATCH {status:'archived'}`）；更新时自动使相关旧任务缓存失效并标记 `specOutdated` |
| GET/POST /teams、GET/PATCH /teams/:id、POST /teams/:id/members、DELETE /teams/:id/members/:botId | 管理项目协作小组与成员分工（归档用 `PATCH {status:'archived'}`） |
| GET/POST /tasks/:id/dependencies | 读取或更新项目内有向无环任务依赖（传 `dependsOnTaskIds`，自动拒绝环路与跨项目依赖） |
| GET/POST /bot-messages、GET /supervision | 读取或发送结构化 Bot 内部通信（带跳数 `depth <= 6`、去重与限流防护；用户直改子 Bot 任务自动向主 Bot 发送 `user_override`）；`GET /supervision` 返回毛球总控监督概览 |
| GET/POST /deliverables、GET/PATCH /deliverables/:id、POST /deliverables/:id/verify、GET /deliverables/:id/download | 创建、局部更新（`expectedVersion` 乐观锁）、结构回读核验与下载真实 Markdown/DOCX/PDF/XLSX 交付物 |

原生读历史使用 `read_history/history` 查询帧。分支和原生归档类变更复用有持久回执的 prepare 命令，携带来源话题、来源 session ID 和操作。连接器核对本地绑定后才调用原生方法。提交后中断且无法核对时进入 uncertain。

## 原生适配器接入

1. 在 `connector/adapters/index.ts` 注册构造器与运行目录配置，实现 `connector/types.ts` 中的 `Adapter` 契约。将启动、认证、方法名和工作目录校验保留在对应适配器及其传输层。
2. `probe()` 只声明可证实的动作。目录、导入、只读历史、额度、`steer` 与 `inspect` 各自按需实现。缺失能力须在服务和界面关闭相应入口。`NodeHello` 能力字段可选，旧节点可继续用原有协议。
3. 注册配置和能力后，使用隔离节点和专用账号验证创建、续接、持久绑定、审批、会话内串行、进程中断和重复命令，再开放桌面配置入口。原生回执只能由对应适配器解释。可参考 `test/connector-recovery.test.mjs` 和 `scripts/smoke-sessions.ts`。

主聊工具次数由工作台记录。可在聊天的「会话」菜单中设置起始次数和硬限，两项均受工作台全局硬限约束。软预算会随任务进展增加；审批前的提议不计入已执行次数。连续失败、重复操作与送达待核对会停止自动执行。真实原生 Agent 内部调用次数与费用由该服务管理。

## 升级与恢复

退出指向实际数据目录的旧实例，再用仓库备份命令保存数据库、附件及连接器状态。示例命令采用尚不存在的目标目录。

```powershell
npm.cmd run backup -- save data backups/before-multibot-v15 --offline --connector data/node-local --connector-config data/desktop-connector.json
npm.cmd run backup -- restore backups/before-multibot-v15 backups/restored-data
```

恢复时选用与备份兼容的程序版本，将其数据目录指向恢复出的新目录，再核对原生连接器配置。`--connector-config` 会脱敏保存并恢复安全的启动参数 `args`、`CODEX_HOME`/`DSH_HOME`/`HERMES_HOME`/`HERMES_DATA_DIR_SUFFIX` 目录环境、`codexProviderMode` 与 `worktree` 字段，同时自动剥离秘密环境变量。模型密钥继续由原有环境变量或密钥文件管理。备份同时包含 `context-settings.json`（若存在），派生检索索引可在恢复后按需重建。切勿用旧版程序直接打开 v15 原库。
