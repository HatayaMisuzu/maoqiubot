# v19 收尾与两批插件验收

基线为 `main` 的 `01b51d0afcd1176fb777037bc1fedeb18643c6ba`。验收在 Windows x64、Node.js 22.22.3 上使用隔离数据目录。仓库的扩展托管机制支持逐个审查、启用和撤权。12 个插件均以可选独立包交付，测试授权和配置只存在于隔离环境。

## 宿主变更

| 执行文件 | 问题及本轮处理 | 相关代码 |
| --- | --- | --- |
| §3 后台插件 | 原 Worker 固定工具名单会排除已有有效授权的插件。真实 Automation 与 Goal 现在同时检查计划/目标显式选择、项目、主体、摘要或 MCP 配置、运行时权限。纯计算及受控声明式 GET 可进入后台。自定义 MCP 的每个后台读取工具由所有者在测试发现后明确选择，并绑定工具指纹。连接和发现阶段纳入在途保护，慢启动不会被空闲回收误关。 | [后台轮次](../../server/chat/system-turn.ts)、[插件宿主](../../server/plugins/host.ts)、[MCP](../../server/plugins/mcp.ts) |
| §4 停止 | 原细粒度停止可能扩大至整个项目。本轮按实际对象和归属解析，写入停止状态后取消运行，回查关联任务、审批、轮次、消息与未确认外部运行。执行器缺可恢复暂停接口时返回待处理原因。 | [停止范围](../../server/tasks/stop-scope.ts) |
| §5 验收 | 原延期计划与手动暂停共用状态。本轮在既有授权字段记录明确的待验收意图。触发、手动执行和恢复检查前置 Goal，自动激活由真实验收结算触发。无法识别暂停意图的旧记录保持暂停，可在 Goal 验收后显式恢复。 | [计划](../../server/automation/index.ts)、[验收结算](../../server/goals/index.ts) |
| §6 工具预算 | 原发现集合可让 Schema 持续膨胀。主聊、小毛球和后台 Worker 共用按序列化尺寸及模型窗口选择的工具预算，近期读取优先。大 Schema 可分页读取，调用使用原参数并由宿主完整校验。授权变化后重新过滤工具，旧项可通过目录再次发现。 | [工具选择](../../server/chat/tools.ts) |
| §7 任务推进 | Schema、配置检查与同一结果重放计为准备或重复。有效证据、资料写入和其他有实质变化的真实回执用于判定进展。后台缺依赖时保留具体原因与已完成工作。 | [执行守卫](../../server/chat/execution-guard.ts)、[后台轮次](../../server/chat/system-turn.ts) |
| §8 高自主 | 按模型管理实际操作判断风险。配置读取、探测和受授权的常规路由沿用自主权限。修改已配置模型、持久切换或主动选择会变更本地配置的操作仍需确认。先前的显式限制、拒绝和审批 revision 检查继续生效。 | [审批](../../server/chat/approval.ts)、[模型管理工具](../../server/chat/tools/workbench.ts) |

## F01–F17

实际 Worker 测试使用可复现的 mock 模型输出，后台服务、持久化、扩展工具和本地进程本身由应用执行。受控网络端点只使用测试数据。

| 编号 | 结果与证据 |
| --- | --- |
| F01 | 通过。真实计划执行声明式 LAN GET 并取得本地 HTTP 返回值。另一计划调用附件 Web Research，将整理后的来源 URL 写入完成回执。未选择扩展的计划拿不到该工具。 |
| F02 | 通过。实际 Goal 由内部小毛球执行，通过 stdio 调用真实 MCP 测试进程、保存记录并验收。范围、工具选择、撤权与授权变化的负向覆盖也有底层宿主用例。 |
| F03 | 通过。撤回声明式授权后发现/执行拒绝，独立时钟工具仍完成，计划留下缺少授权的阻塞原因。恢复持久授权后真实计划成功请求受控端点。 |
| F04 | 通过。API 验证跨项目计划、错误 Task/Run 组合及精确 Task、Goal、Schedule 停止，同项目无关工作与第二项目继续保留。 |
| F05 | 通过受控节点验证。活动个人主聊实际派发带项目关联的外部任务。项目停止取消对应主聊轮次，向 WebSocket 节点下发外部取消，断连期间仍报告待确认。重连收到终态后回查通过，迟到事件和重启未复活任务。真实第三方 Agent 节点未配置。 |
| F06 | 通过已有支持范围。计划与目标可恢复，Task 执行器返回无可恢复暂停接口的原因。已停止的工作重启后保持终态，历史与交付保留。 |
| F07 | 通过。验收前到期无法触发，`resume` 和手动运行返回 409。Goal Worker 用真实记录验收后计划自动激活并实际发生下一轮。 |
| F08 | 通过已测路径。验收之前用户暂停的计划经后续验收和重启仍暂停。作用域停止后的计划经重启仍取消。 |
| F09 | 真实宿主连续发现 70 个工具并重新发现旧项。超过 30,000 字符的 Schema 分页回读、在 16K 模型窗口预算内调用，由完整定义校验参数；停用即撤回定义。未做同一真实模型跨会话长时间压力测试。 |
| F10 | 已覆盖重复回执、不同参数错误可纠正、等价无推进循环拦截和有新成果的持久工作。历史记录的 20 次执行/25 次重放未逐条复现。 |
| F11 | 测试中内部研究项目零逐项确认；模型探测和已授权的路由用例通过，风险操作及跨项目仍需现行权限。没有真实计费模型的自主选型用例。 |
| F12 | 12 个插件完成独立审计和功能复验。宿主执行可调用工具、读取 Skill 和测试真实事件。逐包的本机依赖及限制见下表。 |
| F13 | 单批及两批已在同一隔离宿主启用并做回归；停用、重启及旧扩展兼容有测试。版本切换和回退使用宿主既有用例，未对 12 个插件分别做升级和回退循环。 |
| F14 | 实际宿主运行附件 Web Research 后台及 Watch Notify 事件。研究中心续行用 Web Research 去重后的实际返回值入库，独立用例中小毛球实际调用 MCP。独立 Skill 后端在各自领域验证，生产权限未发放。 |
| F15 | 有模型最终请求以及 5/35/95 个扩展的懒启动、并发、休眠、热/冷调用测量。Watch Notify 的事件适配器涉及常驻监听，运行期 RSS 与多用户长时间负载未测。 |
| F16 | 研究中心 mock 模型走真实派发、工具、入库、五项交付及回读验证，验收激活计划，实际调用附件 Web Research 后入库并停止。真实模型自主质量、调用费用和长期运行负载未测。 |
| F17 | 发包脚本构建 12 个独立 ZIP，测试重解包并比对批次内单包字节，然后由干净宿主从当轮成品执行导入、审查、启用与调用。发布清单含两批及每个单包的 SHA-256。 |

主要用例见 [真实 Worker 与成品插件](../../test/v19-followup.test.mjs)、[研究中心与自主性](../../test/v19-autonomy-reliability.test.mjs)、[工具容量与 MCP 授权](../../test/v19-plugin-scale-benchmark.test.mjs)。

### R1–R18

| 编号 | 回归用例 |
| --- | --- |
| R1 | 新装默认、旧设置迁移、自定义限制及回滚。 |
| R2、R3、R10 | 拒绝单项后继续；高风险拦截；审批期间资源 revision 变化即失效。 |
| R4、R13 | 不同错误允许修正，重复等价空转被拦截，并核对执行与重放统计。 |
| R5、R14 | 区分 Web 读取和搜索依赖，配置后实际请求，显式禁用跨重启保留。 |
| R6、R7、R9 | 局部失败隔离；重启恢复已提交回执及不确定写入；双项目/小毛球撤权及已停止工作不复活。 |
| R8、R12 | 非优惠项目的通用动态空间；验收后真实激活；精确停止。 |
| R11 | 工具分片发现、远端目录末尾检索、懒启动、休眠后唤醒及模型工具预算。 |
| R15 | 缺密钥的模型无 HTTP 请求、无法选择，保留现有模型。 |
| R16、R17、R18 | 调度器同步及异步故障隔离、致命 SQLite 错误可诊断、登录票据日志脱敏。 |

## 两批插件

外层原 ZIP 的 SHA-256 为 `392e77cb28ac7847228f880ccfa0d3cfc34ce99a7563849d6547dc4100ba32be`。每个原文件名、插件 ID、批次与原包 SHA-256 见 [原始清单](../../plugins/packs/original-packages.json)。发布件 `plugin-packs.json` 逐条记录原始及成品版本和摘要。下表的工具数按真实 SDK 注册计，独立程序另列。各包的 README 和锁文件记录具体平台与依赖。

| 批次与源码 | 原 → 成品 | 宿主注册 | 实际验收、依赖与权限 |
| --- | --- | --- | --- |
| 1 [data-lab](../../plugins/packs/batch1/data-lab) | 1.0.0 → 1.0.1 | 1 工具 | 图表 Schema 和错误字段，增加混合类型 X 轴拒绝；本机 Polars 和 Vega 转换器验证数据处理与图像导出。SDK 工具使用显式输入，独立后端按路径授权。部分平台 Symlink 用例跳过。 |
| 1 [document-studio](../../plugins/packs/batch1/document-studio) | 1.0.0 | Skill | 读取 Skill，实际处理 DOCX/PDF。独立 Python 后端读写需目录授权，系统 OCR、Office 转换依赖和部分平台用例未验证。 |
| 1 [file-workbench](../../plugins/packs/batch1/file-workbench) | 1.0.0 | 1 工具 | 宿主比较文件清单并拒绝路径穿越，独立 Python 后端测试清单、计划和回退。写入使用授权根目录。部分 Symlink/平台用例跳过。 |
| 1 [local-workbench](../../plugins/packs/batch1/local-workbench) | 1.0.0 | 1 工具 | Windows 系统摘要与参数拒绝、受控本机执行器拒绝越权。独立探测需要本机工具和明确授权。桌面应用实际点击流程未验证。 |
| 1 [repo-workbench](../../plugins/packs/batch1/repo-workbench) | 1.0.0 → 1.0.1 | 1 工具 | SDK 处理真实 diff 输入、修复把形似文件头的 hunk 正文误当头部及二进制补丁统计。独立 Git 读工具按仓库目录授权。 |
| 1 [web-research](../../plugins/packs/batch1/web-research) | 1.0.0 → 1.0.1 | 2 工具 | 实际目录和 Schema、查询式生成、去重与来源保留，非法日历日期与非法 URL 拒绝。后台测试执行来源整理。该 SDK 能力只处理输入，实际网页获取仍由授权来源承担。 |
| 2 [extension-hub](../../plugins/packs/batch2/extension-hub) | 1.0.0 | 3 工具、Skill | 宿主执行 SDK 兼容检查，独立测试实时访问 GitHub 与官方 MCP Registry，校验注册清理与取消。联网需要审查并允许外部网络。 |
| 2 [media-lab](../../plugins/packs/batch2/media-lab) | 0.1.0 → 0.1.1 | Skill | FFmpeg 实际转换、探测及取消，修复 Windows 取消后输出文件仍被进程占用和 Python 命令选择。显式本地读写授权；faster-whisper 权重未配置。 |
| 2 [personal-office](../../plugins/packs/batch2/personal-office) | 0.1.0 | Skill | 真实 loopback 服务检查隔离、令牌与路由授权。OAuth、邮件及日历的正式账号未配置。独立后端需显式账户与操作授权。 |
| 2 [service-connect](../../plugins/packs/batch2/service-connect) | 1.0.0 | 1 工具 | 宿主转换合法 OpenAPI GET，拒绝缺失 operation。独立测试本地实际桥接和范围隔离。实际网络访问按目的地主机及方法另外授权。 |
| 2 [storage-recovery](../../plugins/packs/batch2/storage-recovery) | 1.0.0 → 1.0.1 | Skill | 使用实际 rclone 和 restic 验证本地传输、加密快照、增量、检查、恢复及撤权清理。修复 Windows 驱动器在快照中的相对路径定位。云端凭据和已挂载远端场景未验证。 |
| 2 [watch-notify](../../plugins/packs/batch2/watch-notify) | 0.1.0 | 1 事件适配器、1 条件检查器 | SDK 真实 `tool.finished` 触发提醒，禁用后计划暂停。独立测试本地监控与通知授权。无生产通知端点。 |

发布安装和回滚方式见 [插件包说明](../../plugins/packs/README.md)。Registry 的独立联网测试首轮有一次 `fetch failed`，复跑时官方 Registry 和 GitHub 均返回实际结果。官方索引仅用于发现。见 [MCP Registry](https://registry.modelcontextprotocol.io/) 和实际版本来源 [rclone](https://github.com/rclone/rclone/releases/tag/v1.76.0)、[restic](https://github.com/restic/restic/releases/tag/v0.20.0)。

## 复验与测量

- `npm.cmd test` 通过 228 项，跳过 1 项 POSIX 专用连接器用例。Windows 同类进程树测试通过。一次高负载试跑发现 MCP 空闲回收与发现握手竞争，已修复并新增慢发现回归。旧模型配置定位测试改为核对工程夹具的具体路径与优先级，避免将本机父目录的真实配置计为失误。
- `npm.cmd run check`、`npm.cmd run format:check`、`npm.cmd run check:unused` 通过。`npm.cmd run test:e2e` 通过 30 项。`npm.cmd run package:desktop` 生成 Windows x64 包并核对主程序、原生 Agent 模块与前端。原生 GUI 与真实账号的完整业务回归未运行。
- 插件 Node 普通测试通过 77 项，跳过 1 项 POSIX 专用用例。Extension Hub 独立联网复跑通过 2 项。用锁文件安装 Python 依赖后运行 `python -m unittest discover -s tests -p 'test_*.py'`。Data Lab 通过 14 项、跳过 1 项，Document Studio 通过 17 项、跳过 4 项，File Workbench 通过 17 项、跳过 4 项。
- `node scripts/build-plugin-packs.mjs` 构建、重解包和独立安装通过。生产账号、OCR/LibreOffice、转录权重、真实模型及长时间资源负载尚未验证。各包 README 提供配置和本机复跑入口。

| 同为 95 个合成扩展 | 基线 | 本轮 |
| --- | ---: | ---: |
| 可选工具数 | 369 | 369 |
| 全量工具定义字符数 | 114,933 | 115,046 |
| 普通对话工具数、字符数 | 11、3,101 | 11、3,156 |
| 宿主重启、冷调用、热调用 | 1,251、160、39 ms | 917、148、28 ms |

本轮对实际包的普通对话测量在 0、6、12 个扩展时均为 11 个工具、3,156 字符。读取 Web Research Schema 后实际工具调用的请求为 24 个工具、9,074 字符，12 个包的隔离宿主重启采样为 260 ms。墙钟数据是单次采样，字符数是序列化字符数。真实服务未配置的路径使用隔离模拟端点，可在对应插件文档列出的环境中复跑。

批次一 `maoqiubot-v19-plugins-batch1.zip` SHA-256 `959bbc47e1fb9335ed580088bfd7c30fb0cfaa53485daec72e1b76f8e4b1ae19`。批次二 `maoqiubot-v19-plugins-batch2.zip` SHA-256 `bd9ea9cb56e27b4c06c286262494ae1460904fc9e79f6a713ac7bb8b37468237`。
