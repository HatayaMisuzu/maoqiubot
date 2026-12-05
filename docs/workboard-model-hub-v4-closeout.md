# Workboard / Model Hub v4 收尾验收

核对日期：2026-12-06，Asia/Shanghai。执行依据为 `F:\MaoQiu_Workboard_ModelHub_Closeout_Execution_v4.md`；本轮在 v2/v3 的现有实现上补齐调用链，没有另建 Agent 管理、任务、审批或插件框架。

## 1. 基线与结论边界

- 开发分支：`codex/workboard-model-hub`；接手续作基线：`25e486df99761277ff31931a38600194d4c3c0d8`。
- 执行文件记录的 main 基线：`f7f1c7d827fac5a48813c53130fd9f0131bce762`。这不是最终远端比较结果。
- 本轮实现与验证覆盖原生配置/发现、共享额度、自动研究、通用验收/恢复、岗位资产试用和专业任务委派。下面分别记录源码能力、受控测试和真实外部运行，不能相互替代。
- **整体结论为部分达成**。可运行的宿主路径已经完成修复及回归；真实 DSH 已经经资源中心运行并实际改进隔离工具。岗位授权资源的轮次间替代、跨模型试用回退及实际压缩/重启资产保留已通过受控生产链路联合验收。真实商业 API 的完整日常岗位对照、公开优惠岗位成长与商业模型迁移效果仍缺实证；本机已保存工作 API 的一次实际 Hub 探测返回 HTTP 403 后停止。原生订阅的逐请求/完成回复/余额等未观测指标继续保持未知，未声称支持“每会话 100 次完成回复”的合规自动换会话。
- 本报告不把候选改进自动部署到生产。真实 DSH 运行在等待具体命令审查时超时取消；代码/测试由 DSH 编写，独立审阅、隔离 Git 版本化和回退由宿主完成。

### 证据强度

| 标记 | 含义 | 本轮实例 |
|---|---|---|
| 源码 | 当前实现存在，单凭此项不证明实际服务可用 | `native-resource.ts`、`acceptance.ts`、岗位资产与委派入口 |
| 受控生产链路 | 用隔离 HTTP/ACP 上游产生确定响应，走真实 API、Tasks、connector、工具、数据库和验收逻辑 | `test/model-hub-*.test.mjs`、岗位委派与故障测试 |
| 真实本地行为 | 实际文件、工具、Git、Node 测试、应用入口或浏览器操作 | 文档落盘、CSV 汇总、补丁读取、独立测试、迁移/备份回退 |
| 真实外部运行 | 当前环境实际访问公开网页或已授权原生供应商 | 公开资料读取、DSH `deepseek-v4-flash`；Hermes 仅配置发现 |

HTTP/ACP fixture 不是商业推理服务，不能证明模型智力、实际费用、供应商身份或自主诊断质量。测试中的主模型请求数为 0，仅指对应隔离测试上游，不推算整个账号的外部使用量。

## 2. 实际改动与复用关系

### 原生资源配置与发现

`model_hub_manage` → `server/workbench/native-resource.ts` → 现有 Agent Manager 的供应商/实例默认配置与应用 → 原生 prepare/session options 真实读回 → Model Hub 路由发布。

- 复用 `updateInstanceDefaults`、`applyInstanceBinding` 和现有运行/回滚路径。忙实例返回 `pending_apply`；未实际生效不登记成可用组合。
- 发现和配置分别处理；不支持的模型、供应商不匹配、读回失败、插件停用及应用失败保留错误和旧配置，不把显示名称当成真实模型绑定。
- 通过现有工具/UI 提供发现、配置、登记、等待原因及高级排障入口。主模型设置与工作资源保持独立。

### 计量与后台维护

`server/workbench/model-hub.ts` 复用现有 `model_hub_runs`、`model_hub_calls`、`model_hub_background_calls` 和用量回执。

- 用明确填写的 `quotaOwner` 关联共享权益；并发、调用/Token 容量、RPM/TPM 与 429 退避在同权益渠道间共用，渠道名称、来源和备注仍独立。没有根据品牌或模型名猜测账号归属。
- API 在真实请求前预留、结果后结算；429/失败也留痕。未知用量不被显示为已知零成本或真实余额。
- 原生运行数与 API 请求数分列。共享权益中出现不可观测原生消耗后，不能按“可见零调用”继续使用依赖精确请求/Token 观测的限额。
- Workboard、已绑定岗位日程、探测/复检沿用 Model Hub 授权。协调、上下文压缩与记忆整理使用独立工作资源和后台计量；没有工作资源时等待/失败，不回退前台模型。
- 旧直接派发及直接小毛球/API Bot 调用遇已托管 API 模型时，在上游调用前阻止绕过。守卫按相同保存模型的 `modelRef` 跨项目检查；个人→项目及项目 A→B 均覆盖，已有项目权限检查保留。

### 自动研究与能力证据

登记/显式研究授权 → `advanceHubResearch` → 普通 Workboard 工作项 → 现有网页搜索/读取 → `model_hub_record_evidence` → 当前版本证据档案 → 原有路由判断。

- 登记、API provision 和原生配置操作可同时携带明确研究授权；未授权不自动花费研究额度。授权固定来源主聊、可用执行实例、待研究能力与任务预算。
- 核对当前任务/运行/线程/执行者/资源绑定的实际网页读取回执、准确版本、精确原文和原始日期。日期缺失保持未知，重录旧资料不延长原始有效性。
- 来源类别为官方、独立或社区；公开来源不能制造本渠道本地能力通过或供应商身份。纯证据刷新不改变正在执行任务的配置指纹。
- 原始证据过期、新实际失败或绑定变化可重建研究；无资源、无网页权限、缺日期或已归档未解决资料不会每个 tick 重新消耗模型。
- 结构化输出探测实际使用一次请求；工具探测使用两次请求，并核对真实工具调用及最终 `OK`，两次均计量。

### 通用验收与恢复

`server/workbench/acceptance.ts` 复用 Goals file/test/metric 规则、Tasks、`delivery.ts`、现有工具回执及交付物版本。

- 支持精确计算、工具结果 JSON Pointer、逐页来源原文/日期/引用、授权目录中的实际文件/格式/结构、真实交付物内容、具备有效原生来源边界的命令/测试/指标。
- `tool.subject` 用实际输出字段区分同一工具的独立对象；`matches` 核验该对象的最新结果。新失败不能靠旧成功通过，无法识别对象、身份字段缺失或截断的工具结果保守阻断旧结果复用。多能力研究不会因相同工具名只保留最后一个能力。
- 同 task/run/format/title 的交付物先选最新候选，再核验状态和正文；新错误同名文档不能回落至旧合格文档。不同标题的独立交付物仍可分别核验。
- 自动验收、归档和恢复分别由既有授权控制。恢复保持任务/工作会话/工作区；只复用同任务、执行者、route/binding、目标/验收/约束范围中曾被宿主审核通过且当前仍有效的证据。
- 新失败和错误替换优先；文件/交付物重新读当前磁盘。未答复问题、权威规范变化、不明异步结果、未恢复写入失败保持等待，不盲目重放副作用；写入失败只允许用同指纹且 rowid 晚于失败的成功回执解除，较早成功不能掩盖新失败。
- 没有新证据进展时持久休眠，重启不重新调用模型。所需工具变更撤销原授权；派发前核验实际工具/插件授权。
- 原生命令验收仅采信当前实现能证明的来源边界：当前任务/运行/实例/工作区，以及对应 `node_events`。不把 Agent 自报“测试通过”或成功退出当作命令回执。DSH 的真实代码改进由独立宿主测试另行验证，未冒充该自动命令验收能力。

### 岗位成长与专业委派

Automation 正常岗位运行 → 真实工具/来源/用量观察 → Experience candidate → `subbot_role_improve` → 岗位版本试用 → 同岗位/同模型可比测量 → 采纳或回退。

- 资产范围为 workflow、knowledge、channels、已授权 skills 及补充 prompt；核心职责、权限和验收不能由成长候选改写。岗位资产按岗位与项目隔离，重启保留。
- 试用并不自动等于已验证 Experience。保留原成功工具和来源质量，按任务目标比较失败恢复、完成、来源质量或实际调用/用量，样本不可比时不采纳。
- 超出轻量岗位能力的 `delegate` 复用 Model Hub、Workboard、Tasks 与现有通信授权，不新建优化 Bot 或任务平台。
- 专业任务补丁须实际文件通过宿主验收后才能被当前岗位 `propose` 读取。读取时同时核对当前文件和完成时宿主 review 留存的 digest，验收后篡改不能用重新计算的摘要自证通过。缺失或失败开发任务保持候选；内联模型补丁不能绕过已委派产物。

- 岗位可显式配置 `resourceRoutes: [{routeId, modelId}]`，缺省仍固定绑定。复用后台 Hub 选择及每请求预留，只在两次日程之间选择已授权、数据范围和工具兼容的独立 API 资源；同次运行固定选择，资源均不可用时记录等待理由，不回退主模型。
- 同一次后台工作 `sourceId` 的后续工具请求沿用已预留的运行额度；会话请求计数使用既有 `quotaScope`，同权益共享、独立权益隔离。跨模型试用不能作为同模型资产改善被采纳；已有资产和版本记录独立于模型上下文。

## 3. A–F 验收矩阵

| 项目 | 判断 | 本轮已确认行为 | 未满足或不能外推的部分 |
|---|---|---|---|
| A 原生资源接管 | 部分通过 | 受控链路覆盖配置/真实读回/忙等待/失败回滚；API Bot 与小毛球配置、探测、派发可复现。真实 DSH 经 Model Hub 完成任务；Hermes 目录及绑定真实发现 | 尚无真实商业 API 的“主聊自然语言登记到普通工作”完整联机样本；Codex 受主聊凭据独立性边界阻止，Hermes 未推理 |
| B 共享额度与会话 | 部分通过 | 共享并发、容量、RPM/TPM、429、重启、直连/跨项目绕过、后台无主模型回退均有受控回归；真实 DSH run 绑定入账 | 原生内部模型请求、完成回复、会话配额、外部账号消耗和余额未知；没有宣称 100 完成回复统计或自动合法会话滚动 |
| C 主动研究 | 部分通过 | 登记/过期事件创建去重研究任务，真实生产工具搜索/读取受控网页，日期/版本/原文正反例，多能力同工具验收，结构化/工具两类专项；另实际读取公开页面 | 没有真实商业工作模型自行完成官方＋独立＋社区全套研究的联机样本；公开资料读取日期缺失且正文截断，未当成完整能力通过 |
| D 普通任务闭环 | 通过（限定已验证路径） | 文档整理、结构化数据汇总、资料核查三类实际工具/文件任务可计划→执行→核验→归档；跨运行补齐、错误替换、无进展/重启、暂停/撤权/停用等测试 | 工具决策来自受控上游，不能证明真实商业模型在开放日常任务中的成功率；任意语义判断仍需授权工作模型/用户，原生命令验收不覆盖所有适配器 |
| E 通用长期岗位成长 | 部分通过 | 两岗位同模型独立工具运行；知识改进采纳、无效提示回退、资产隔离/重启；岗位→原生任务→真实补丁→宿主验收→试用/采纳及失败/篡改反例 | 公开 AI 优惠资格/限制的真实商业模型成长未完成；岗位已在显式授权名单内完成耗尽后切换、实际压缩和重启联合回归，但没有真实商业模型迁移质量对照。受控 ACP 委派与真实 DSH 改进是两条不同证据链，未拼成一次真实岗位自治 |
| F 质量准入与隔离改进 | 通过（分段实证） | 错来源、错文档、失败/缺失/篡改补丁均保留待审/候选；合格产物按授权归档。真实 DSH 编写隔离工具改进及测试，宿主独立验证、版本化、回退、恢复 | 原生任务因审查等待超时取消；最终提交和回退由宿主完成，非全自动 Agent 发布；未安装/部署隔离候选到生产 |

## 4. 逐适配器指标与真实运行

| 载体 | 本轮真实状态 | 可用于本轮判断的指标 | 不能据此声称 |
|---|---|---|---|
| API 小毛球 / API Bot | 隔离 HTTP 服务经过生产请求与工具链；本机真实工作 API 探测 HTTP 403，停止后无任务/岗位样本 | 宿主每次请求的预留/结算、上游返回 Token、线程内请求累计、429、任务/后台归属；fixture 单请求常量 Token 仅用于账本断言 | 上游实际订阅余额、外部消耗、供应商身份、真实成本或智力；API 请求次数不是供应商“完成回复次数” |
| DSH | `deepseek-v4-flash` 真实 ACP 运行、真实代码和测试产物 | 运行/任务/线程/route/channel/binding，原生运行数，实际工具与 Node 测试事件；`usage:null` | 不能将 `nativeRuns=1` 换算成 1 次模型请求或回复；Token、费用、余额及会话回复计数未知 |
| Hermes | 真实 ACP 握手、目录发现、当前模型 `custom:xingchi:gpt-6.1-sol`、effort `high`，路由已登记 | prepare/session options、会话配置及 `inferencePerformed:false` | 未执行推理，不能记作任务通过、质量/成本通过或内部调用可观测 |
| Codex | 本轮 Hub 返回 409：无法确认与主聊凭据独立；另一次准备曾超时 | 实际错误及等待日志 | 没有绕过隔离、没有伪装推理成功；不能借此前直连烟测代替本轮 Hub 验收 |

### 已保存工作 API 的实际验证

只读盘点确认本机保存 `gpt-6.1-sol` 工作 API，工具/结构化输出及个人、项目数据共享已启用；端点和凭据与当前原生主聊不同。此差异不证明上游账号、价格或余额独立。盘点为 `build/workbench-v4-api-resource-inventory.json`，未输出端点或凭据。

在新隔离数据目录复制模型配置，凭据只由执行子进程环境变量引用，经真实 Model Hub provision 发出一次探测。2026-12-06 03:09:45 至 03:09:46（Asia/Shanghai）上游实际返回 **HTTP 403**，宿主账目为 `kind=probe, ordinal=1, outcome=failed_or_uncertain, totalTokens=null`；之后停止，没有派发普通任务或岗位。主聊模型请求和原生主聊运行均为 0，三份原配置文件哈希不变。记录在 `build/workbench-v4-real-api-p88HNL/result.json`、同目录 `failure-boundary.md` 及 `build/workbench-v4-real-api.log`。这是真实端点拒绝结果，不是网络连接失败，也不证明该资源是低价模型。后续只需在原有安全入口确认该资源的服务访问权限后再补一次有限验收，不绕过 403、不购买服务、不反复重试。

### DSH 的两条真实链路

1. 只读说明任务：`build/workbench-v4-native-dsh-vfZsFC/result.json`；run `ed38d2eb-6680-4d25-9831-577c0957883e`，task `302a17d2-ae8b-4975-a7ae-104018ddd861`，状态 completed。经 Hub → Workboard → Tasks → connector → ACP，实际回复核对给定四个脚本；`mainRuns=0`，`nativeRuns=1`，用量未知。该任务不算代码/Skill 改进。
2. 隔离代码改进：`build/workbench-v4-real-improvement-final-musOy5/result.json`；run `87e1ffaf-daa1-4eaa-8b06-53b547eb14ac`，task `38f32fed-fc48-4e89-aa66-12f4f1ab018d`。DSH 修改现有 `repo-workbench` 的 `diff_summary` 隔离副本，按 unified hunk 的 old/new 行数预算终止统计，修复邮件 patch 尾部被误计为删除的问题；不是为一条测试字符串增加 footer 特判。

第二条链路的原生测试 9/9，宿主独立测试 5/5；恢复基线后相应反例重新失败，恢复候选再次 5/5。隔离基线为 `9848e33f559c6dc124c55b446b51f495b97a5239`，宿主审阅后的候选提交为 `cc19031b48be40ff8c77e2c7f679ea16ddf51359`，隔离工作区最终干净。主模型运行数 0，原生配置未变，生产 `plugins/packs/batch1/repo-workbench/index.mjs` 未替换。

实际边界：第一次尝试提出修改工作区与父目录 ACL 的请求，未批准并取消；重开只批准经核对的隔离工作区具体命令。第二次等待具体命令审查达到九分钟时限后取消，不能称原生任务完成或 Agent 自行提交成功。完整回执为 `native-command-results.json`、`permission-receipts.jsonl`、`host-rollback-final.log`、`host-restored-final.log`。

其他原生记录：`build/workbench-v4-native-hermes-EVlvCi/result.json`；`build/workbench-v4-native-codex-JqJndL/failure.json`。没有继续重复消耗同一受阻组合。

## 5. 普通任务、成长与成本结论

| 场景 | 实际执行与验收 | 反例/恢复 | 可报告的消耗边界 |
|---|---|---|---|
| 日常文档整理 | `deliverable_create` 实际生成 Markdown；核对必要正文和不少于两个标题，自动归档 | 内容错误、同次同名新错误、跨运行错误替换均保持待审 | 最初合格文档、数据、错误文档三场景各 2 次 fixture 工作请求，合计 6；真实商业费用未知 |
| 结构化数据汇总 | `data_process` 实际解析两行 CSV 并汇总为 5，工具结果核对后归档 | 后续同工具返回 count=2 时不能复用早先 sum=5 | 按生产模型请求记账，工具步骤不另算模型请求；无商业模型质量对照 |
| 资料核查 | 生产网页工具实际读取受控页面，逐页匹配原文/原始日期/引用后归档 | 跨页混证、错日期、重复引用失败；未读来源/跨运行回执不能自证 | 对应上游全部为工作 fixture；另有公开读取，但两者不是同一次商业研究运行 |
| 档案格式岗 | 两次正常运行的参数错误形成候选；岗位自有成长工具提出 knowledge 资产；下一次同模型运行工具成功后采纳 | 原工作流/验收不被改写，重启保留 | 同工作模型的工具可靠性对照，失败工具恢复为 0、成功工具为 1；不推算真实低价模型收益 |
| 监督参数岗 | 同模型、不同资产与职责，试用补充 prompt | 工具仍失败，没有可比改善，自动回退；无岗位串用 | 失败试用保留 Experience 轨迹，不升级为 verified/正式 Skill |
| 岗位专业委派 | 受控 ACP 进程通过 connector 与通信 bridge 实际写 JSON 补丁，Workboard 核验文件；岗位正常日程再试用/采纳 | 缺失补丁保持 candidate；验收后篡改拒绝，恢复原文件后才可试用 | 两个专业任务/两个 Hub run；受控协议服务不等于商业 Agent 自主推理 |

实际公开读取使用既有 `readPage` 与环境代理成功访问 `https://openai.com/index/gpt-4-1/`，标题为 Introducing GPT-4.1 in the API，读取时间 `2026-12-05T17:48:32.103Z`（本地 2026-12-06 01:48:32），正文 10,000 字符且 `truncated:true`，原始发布日期缺失→未知。记录在 `build/workbench-v4-public-source-proxy.json`。该记录证明当前环境可读此公开来源，不证明完成三类来源研究，也没有复制文章正文到本报告。

岗位联合回归：`test/workboard-model-hub.test.mjs` 中“岗位仅在轮次间按授权资源替代，同轮多请求共用run额度且独立渠道会话不串算，跨模型试用及压缩重启保留岗位资产”实际执行 A 三轮七次请求、B 两轮和压缩共五次请求；核对跨模型成功仍回退试用、岗位 Bot 固定配置和线程身份不变、真实生成压缩段且计量、重启后 workflow / knowledge / channels / skills 仍进入岗位上下文；关闭 B 后无可用资源时没有新模型请求。最新定向 1/1，相关成长/委派组 4/4，日志 `build/workbench-v4-e6-final.log`。

没有真实可比的商业 API 样本，因此不作质量、速度、费用节省百分比或供应商优劣结论。

## 6. 本轮验证记录

以下记录按实际运行快照分别列出，不把多轮重复测试累计成一次全量通过。最终审查后新增/修复的用例需要看对应定向结果，不能仅用较早全量日志证明。

| 验证 | 实际结果 | 记录 |
|---|---|---|
| `node --test --test-concurrency=1 "test/*.test.mjs"` | 305 tests：303 pass、2 skip、0 fail；300 个顶层测试，冻结源码后完整串行运行 | `build/workbench-v4-full-freeze.log` |
| `npm.cmd run test:e2e -- --workers=3` | 32/32，37.3s，冻结源码后运行 | `build/workbench-v4-e2e-freeze.log` |
| 原生配置受控专项 | 6/6 | `build/workbench-v4-native-controlled.log` |
| 插件生命周期专项 | 18/18 | `build/workbench-v4-lifecycle-tests.log` |
| 迁移相关专项 | 8/8 | `build/workbench-v4-migration-tests.log` |
| 已记录研究专项（最终多能力修复前） | 12/12；之后新增多能力/末次失败回归另跑 13/13 | `build/workbench-v4-evidence-final.log`；最终多能力运行结果在本次执行记录 |
| 已记录文档/恢复定向 | 2/2；之后同次同名错误替换回归通过 | `build/workbench-v4-acceptance-final.log`；最终定向运行结果在本次执行记录 |
| 最终跨项目计量专项 | 8/8，含个人→项目、项目 A→B；直聊/旧派发上游请求与计量记录均为 0 | `test/model-hub-accounting.test.mjs` 对应最终执行结果 |
| 岗位成长/专业委派/恢复定向 | 最终相关组 4/4，另 E6 联合 1/1；含实际 ACP 文件交付、篡改拒绝、正常采纳、资源替代和压缩重启 | `test/workboard-model-hub.test.mjs` 对应最终执行结果 |
| 类型、未使用、格式检查 | 最终冻结源码检查全部 exit 0；未使用检查覆盖 148 个 JS/CJS/MJS 文件及 TS | `build/workbench-v4-check-final.log`、`workbench-v4-unused-final.log`、`workbench-v4-format-final.log` |
| UI 烟测 | 桌面与 390px 窄屏，无浏览器异常；原生 pending/error 的部分状态来自受控夹具 | `build/qa/model-hub-closeout/` 下脚本及截图 |

全量的两个跳过项：RPC EPIPE/SIGTERM 后代进程终止测试的平台跳过，以及 N13 发行运行时诊断检测不到本机 Electron 运行时。跳过不记作功能通过。

两次早先 `npm.cmd test -- --test-concurrency=...` 的参数落在 glob 后，没有按预期串行，遇到 Playwright MCP 超时及 v19 子进程等待后人工终止（exit 1）；不列为通过。对应 MCP 实际浏览器、R16/R17/R18 及 17.1 全链路分别隔离复测通过，之后以上正确参数顺序的串行全量通过。并发负载是可能原因，未把它当作已经证明的唯一原因。

### 迁移、插件与包体

- 最终冻结源码已重新构建至 `build/workbench-v4-release/Xiaomaoqiu-win32-x64/`，实际包含 `Xiaomaoqiu.exe` 与完整 `resources/app/`；用户现用 `dist/` 整树构建前后哈希一致。原隔离包留档至 `build/workbench-v4-release-archive/Xiaomaoqiu-win32-x64-20261206-031711/`。构建记录：`build/workbench-v4-package.log`。
- 最终 `build/workbench-v4-package-source-check.json` 为 `passed:true`，核对 354 个运行时文件及本轮全部 24 个变更生产文件；353 个逐字节一致，`package.json` 仅有 Electron Packager 明确移除 `private` / `scripts` / `devDependencies` 的标准转换，其余字段（包括依赖）严格一致，原始与包内哈希均保留。先前旧包不一致记录及本次初次按原始字节比较 manifest 的失败已由最终具体核对取代，没有忽略未解释差异。
- 新包生产入口、两个插件独立停用/卸载/重装、重启保留与快照恢复通过：`build/workbench-v4-packaged-smoke.log`；并用实际成品 `Xiaomaoqiu.exe` 的 `ELECTRON_RUN_AS_NODE=1` 执行同一入口，Electron 45.5.0 通过：`build/workbench-v4-packaged-electron-smoke.log`。这是成品内服务器入口烟测，桌面及 390px 交互另见浏览器/UI 记录，不把 Node 模式说成完整桌面 GUI 操作。
- 包内真实 `scripts/backup.ts` 离线备份→恢复、重新启用插件、任务/渠道保留及 SQLite integrity / foreign_key 检查通过，分别由 Node 和成品 Electron 运行：`build/workbench-v4-packaged-backup-smoke.log`、`build/workbench-v4-packaged-backup-electron-smoke.log`。
- 数据库版本仍为 21；实际隔离 v20→v21 迁移保留 Workboard/渠道和两个插件状态，旧宿主拒绝 v21，恢复 v20 快照可返回旧宿主：`build/workbench-v4-migration-electron-smoke.log`。本轮最后的包发布/备份相关回归 18/18：`build/workbench-v4-package-backup-regressions.log`。
- 插件 ZIP 最终重新构建到 `build/workbench-v4-plugins/`。`workboard-1.0.0.zip`、`model-hub-1.0.0.zip` 与组合包 `maoqiubot-workbench-plugins.zip` 采用现有宿主功能型兼容声明，没有新增包架构。记录：`build/workbench-v4-plugin-packs.log`。

| 最终本地产物 | SHA-256 |
|---|---|
| `build/workbench-v4-release/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`（250,425,856 字节） | `bc93efb436f75278fee8392d8428a3b82b3ac19c8f2e7fdcca50d12ea7eaf81f` |
| `build/workbench-v4-plugins/workboard-1.0.0.zip` | `66b7de4ca30e1965151d01c43afc9a46b601b9d6f1412f81e2cab880abe58f18` |
| `build/workbench-v4-plugins/model-hub-1.0.0.zip` | `b745461c88912b89e464592a3b0cd811ae17f56aac2d8fa8a7592fde71a380c5` |
| `build/workbench-v4-plugins/maoqiubot-workbench-plugins.zip` | `fd813b031c7524fa2ff30f1b9db822127c12dec70583d8362b3bdadf8bd77281` |

这些是本机隔离构建产物，不提交 `build/`、`dist/`、`backups/` 或任何运行数据/凭据。

## 7. 剩余边界与交付核对

1. 原生内部逐请求、完成回复、上游会话与订阅余额没有可靠本轮回执。带这些精确限制而不可观测的组合仍不可自动调度；可改用独立、可观测的兼容 API 工作资源，不能模拟计数或强制换会话绕限。
2. Codex 凭据独立性未确认，Hermes 本轮只完成配置发现。需要独立合法凭据/实际可用服务后才能补其真实推理；不削弱已有隔离以取得“通过”。
3. 商业工作 API 的普通任务、公开优惠岗位真实障碍与成长没有完成联机对照。已实现的通用机制和受控故障验证不代替这类效果证据。
4. 岗位授权替代资源、压缩和重启的联合链路已受控验证。原资源按运行数限制三轮并实际发出七次请求，独立替代资源按会话调用数限制承载两轮加压缩共五次请求；没有跨资源串算、同轮切换或主模型回退。该结论不外推真实商业模型的等效质量。
5. 真实 DSH 隔离候选已验证但未生产采用；候选保留原版本和回退路径。岗位受控委派与真实 DSH 专业改进不能合并描述成一次真实岗位自治闭环。
6. Source delivery verified: commit a3256601bf662e0302143d2de66855906612375d was pushed to codex/workboard-model-hub; git ls-remote returned the same SHA. After fetch, comparison with origin/main (f7f1c7d827fac5a48813c53130fd9f0131bce762) was 0 behind / 3 ahead. No CI run was returned for this exact source commit. The checked workflow triggers on pull requests and pushes to main; no workflow was modified and no PR or merge was created. This verification is added in a separate report-only commit; its final SHA and remote equality are recorded in the delivery response. Build artifacts, live data, credentials and native configuration are excluded from Git.

升级时先保留旧宿主和完整数据备份，验证新包后再切换；如需回退，使用与旧宿主数据库版本兼容的既有快照，不把已经升级的新数据库直接交给旧宿主。此过程使用现有备份/恢复和插件生命周期功能，无新增账本或治理框架。
