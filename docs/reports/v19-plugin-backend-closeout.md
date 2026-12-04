# v19 插件后端、默认库与自主运营收尾验收

日期：2026-12-05（Asia/Shanghai）。起始提交：`679b548d65c287ca11313995badf7746acf8341a`，分支 `main`。本报告对应本次收尾提交；最终远端提交和下载入口见文末交付记录。

## 实现结果与边界

12 包均可从离线默认库或 ZIP 安装。共有 **42 个实际工具：10 个原 SDK 工具、32 个新增受控后端工具**；新增部分包含 9 个状态诊断工具，不能算作 32 项新的业务处理。另有 Watch Notify 既有事件适配器和条件检查器。普通聊天仍按需发现 Schema，不注入全部插件。

保持 SDK v1。`controlledBackend` 只选择发行版固定适配器，要求当前完整内容与审查源码一致且所有者授信，不为任意插件提供 shell 或系统权限。复用真实 principal、项目、文件根、模型分享、当前摘要与后台来源 revision/工具白名单。文件读取拒绝路径逃逸、敏感路径、junction/符号链接及硬链接；派生文件先私有暂存、核验类型/大小/摘要，再独占提交并注册可下载附件。撤权/停用中止在途进程，Windows 精确回收进程树。

真实产物的内容摘要、状态和来源证据可推进执行守卫；时间戳、随机 ID、重复附件和自报成功不能无限重置。12 步无进展先调整策略，长期空转仍截止。安全读取可合理刷新，写入和不确定副作用不自动重放。额外补修 Goal/Automation 成功空回执计数遗漏：连续 5 次空回执停止，与主聊一致。后台口头回复不能将未解决的撤权/缺依赖判为成功。

受审查且在现有授权根内的新派生文件使用已有 routineWrites 策略，减少重复审批。移动/备份、进程配方、UIA、代码授信、账户和权限增量继续走对应边界。默认库集中暂存和审查，安装、启用、信任、依赖、账户及实际运行分别展示；相同内容不重装，停用跨重启保留，升级/回退不恢复撤销的后台授权。模型选择沿用已有安全选型与共享规则，本轮未另造路由器。

最终回归另修正两处接入问题：适配层顶层导入共享工具造成 MCP 初始化循环，改为实际调用时加载原授权函数；插件停用的迟到列表刷新可能覆盖用户新导航，现按原弹窗内容核对，受控延迟 E2E 修复前失败、修复后通过。

## 逐包能力与工具

所有工具均要求启用且当前摘要授信；后台还须单独选择工具并获授权。表中名称省略共同前缀 `包名下划线形式__`。

| 包 / 版本 | 实际工具后缀 | 真实接入及验证 | 仍有边界 |
| --- | --- | --- | --- |
| data-lab 1.0.2 | chart_spec、query_files、export_analysis | CSV/表格只读 SQL、连接/汇总，JSON/PNG/SVG；真实聚合值、PNG 解码、附件回读 | Python 与锁定依赖；图表另需 optional 锁；不开放任意 Python/UDF |
| document-studio 1.0.1 | inspect_document、create_slides、edit_document、convert_document | PDF/DOCX/XLSX/PPTX 回读，PPTX 生成、局部修订及 PDF 操作；DOCX/XLSX/PDF 生成复用 deliverable_create/update/verify | Office/Poppler 等转换/渲染依赖未在本机就绪；不宣称复杂版式保真或公式重算；OCR 未注册 |
| file-workbench 1.0.1 | compare_manifests、inventory、plan_batch、apply_batch | 清单/哈希，copy/move/rename 预览、执行与逆向回退；越界拒绝 | Python 标准库；整批非事务；计划一次性且 5 分钟过期；可恢复删除/压缩未接宿主 |
| local-workbench 1.0.2 | system_summary、backend_status、process_check、run_recipe、uia_operation | 固定 Node 进程诊断、启动/查询/停止、所有者进程配方；Windows 两个自建窗口中文输入、密码保护、跨 PID 和启动身份拒绝 | 工作台服务器桌面；UIA 需锁定 Python 依赖和解锁桌面；无 PTY/持久终端；截图未开放 |
| repo-workbench 1.0.2 | diff_summary、backend_status、repository_read | 真实临时 Git status/diff/log/branches/remotes；Unicode/C-quoted 敏感路径拒绝 | 只读；GitHub 认证 REST 与 Git 写入不通过此工具开放 |
| web-research 1.0.2 | query_plan、source_table、backend_status、archive_sources | 复用真实 web__search/read，去重归档仅接受当轮真实来源 ID，生成 JSON 附件 | 关键词/表格本身不联网；生产搜索需既有 Brave/SearXNG 配置；真实公网研究质量未验 |
| extension-hub 1.0.1 | candidate_check、mcp_registry_search、github_repository_search、backend_status | 固定 Registry/GitHub 发现及兼容检查；2 项实际公网读取；导入/升级/回退复用现有 plugin_* | 发现不授信、不执行候选代码；需对应网络授权 |
| media-lab 0.1.2 | backend_status、probe、transform | 真实 FFmpeg/ffprobe 转换、裁剪/缩放/抽帧等，重新探测及取消/清理 | 需 FFmpeg/ffprobe 与可用 codec；ASR/OCR 未接宿主，无模型权重 |
| personal-office 0.1.1 | backend_status、account_query、draft_mail、calendar_conflicts | 固定账户 GET、草稿、冲突检查；真实受控 HTTP 服务验证账户隔离与未授权发送拒绝 | 生产账户未测；OAuth/IMAP/SMTP/CalDAV/CardDAV 未实现；草稿不是发送 |
| service-connect 1.0.1 | openapi_operation_to_http_tool、backend_status、connection_read | OpenAPI 待审草稿、固定 GET 实际请求；方法/参数/目的地/重定向/秘密边界 | 所有者配置连接；草稿不自动获权；不开放写操作；专项 DNS/TLS 诊断未注册 |
| storage-recovery 1.0.3 | backend_status、inventory、local_backup | 真实 rclone copy，restic 初始化/增量备份/快照/校验/内容恢复；逐文件哈希、取消；补修 nlink 检查阻断根外硬链接 | 本地专用目录；拒绝活跃数据库/敏感路径/重叠根/恢复覆盖；密码仅环境引用；云同步未开放，未验证 ACL/所有者恢复 |
| watch-notify 0.1.1 | backend_status、wait_file_change | 宿主事件/条件→Automation，单文件变化按内容去重，超时/取消/停用释放 | 有限时监听；不隐藏创建永久目录监控；生产通知/webhook 未接宿主 |

详细配置、权限和剩余独立能力见各包 README/COMPATIBILITY、[宿主指南](../plugin-controlled-backends.md)与[插件安装指南](../../plugins/packs/README.md)。没有账户或依赖的操作返回具体阻塞，不在调用期间下载安装。

## 验收矩阵

“通过”仅指表述的受控工程场景。模型决策使用 fixture；HTTP、进程、Python、CLI、Worker、SQLite、文件及下载回读是真实执行。受控样本不能证明生产模型自主质量或完整行业研究。

| 项 | 结论与证据 |
| --- | --- |
| N01 | 既有授权/迁移/首次验收/停止/拒绝回归：v19-autonomy-reliability、v19-followup 与完整测试 |
| N02 | 主聊/小毛球及后台真实调用：v19-python-backends、v19-node-backends、v19-backend-composition |
| N03 | 跨项目/目录/账户、撤权、停用、更新、敏感 Git 路径、链接/硬链接、取消、并发同名输出拒绝均有负向测试 |
| N04 | 12 个成品 ZIP 从干净宿主安装并核对注册；逐包适用独立测试及后端真实调用；未注册能力如上明确列出 |
| N05 | 真实 HTTP→CSV→DuckDB→PNG/PPTX→附件/记录回读，非平凡汇总及 DOCX/XLSX/PDF/PPTX 局部修订 |
| N06 | 临时目录整理与回退、Git、固定进程及 Windows 自建测试窗口 UIA 已验 |
| N07 | 受控服务与真实本地 rclone/restic/事件已验；生产账户/云/通知未验 |
| N08 | 普通未知插件与受控证据推进，重复/伪造/随机 ID 不无限推进：v19-plugin-progress |
| N09 | 16 次普通扩展/真实 Python 工作跨越 12 步完成；空转调整、5 次空回执、24 步有界截止及预算/取消保留 |
| N10 | 真 Goal/Automation/内部小毛球 Worker 调用非 Web 后端并持久化，撤权/缺依赖结算阻塞；范围停止后不复活 |
| N11 | 默认库 API/UI、批量暂存、授信、旧 679b548 包升级、停用持久化、回退不恢复授权：v19-plugin-catalog/E2E |
| N12 | 授权根内受控新派生文件无需重复审批，危险操作仍拦截；现有选型配置回归 |
| N13 | 5/35/95 合成及 0/6/12 实际包；懒启动/空闲/在途/取消、后台资源采样；不作长期生产性能保证 |
| N14 | 受控研究五项均由工具生成、主毛球逐份验收 excerpt，API 内容与真实附件下载核对标题、来源和 SHA-256，再激活计划并停止 |
| N15 | **阻塞**：项目 activeId=codex；本机 `codex login status` 返回 Not logged in。未切换到其他供应商或读取凭据；真实模型自主质量未验 |
| N16 | 12 单包、2 批 ZIP、机器清单，可复现构建/哈希/干净安装/旧包升级/回退；最终构建、桌面包和远端 artifact 见下文 |
| N17 | 最终质量、完整单元/集成/E2E、桌面打包、Git 与 CI 结果见下文；所有跳过单独列明 |

## 测试环境与结果

Windows x64，Intel i7-12700H（20 逻辑核），内存约 31.8 GiB，Node 22.22.3、npm 12.0.2、隔离 Python 3.13。真实 rclone 1.76.0/restic 0.20.0；Python 按仓库哈希锁安装，UIA 用独立环境。没有复制生产数据库或修改生产文件。

起始 `679b548` 独立源码快照已跑 check/unused/format、测试 226 通过/3 跳过、E2E 30 通过。跳过包括 POSIX 进程测试以及缺少 MarkItDown/Pandoc/ripgrep 的文档路径。不能把旧报告中的不同环境数字当作本轮基线。

本轮逐包原有适用测试：15 suites，138 项，128 通过、10 跳过、0 失败。新增硬链接负向与实际 rclone/restic 用例在补修后重跑。跳过包括 Repo 的 Git 进程组、Data 的 symlink、Document 的两项 POSIX 进程树/O_NOFOLLOW/Office 渲染、File 的 FIFO/ctime/两项 symlink；Windows 不具备对应平台条件或可选依赖。宿主测试中默认 Electron 安装目录缺失的用例，另用最终新发行版 Xiaomaoqiu.exe 独立执行 1/1 通过。

逐包口径：Node 79 项（78 通过/1 跳过）、公网 live 2/2、Python 57 项（48 通过/9 跳过）。Windows Git 派生进程树未验证，不能把 Python/固定进程/存储 CLI 的取消结果扩大到所有 Git 子进程。

首轮同时运行完整 Node、E2E 与多个后端套件，并有原聊天遗留测试进程，出现握手/启动/浏览器超时。这轮不计通过；已仅终止核对过命令与 PID 的本任务测试树，再按低并发重跑。未为超时放宽生产保护。

最终完整测试命令 `node --test --test-concurrency=4 "test/*.test.mjs"`：259 项，257 通过、2 跳过、0 失败。两项为 Windows 不适用的 POSIX EPIPE 进程测试，以及本机默认 Electron 路径缺失；后者用发行 EXE 补测。另新增 Windows 取消竞态回归，覆盖并发停止和父进程先退出后重试进程树回收；定向测试 10/10 通过。

`npm.cmd run check`、`npm.cmd run check:unused`、`npm.cmd run format:check`、`git diff --check` 均通过；UI 最终修复后再次类型检查和 JS 语法检查通过。`npm ci` 已在本次连续任务初始化实际执行。最终 `npm.cmd run test:e2e`：31/31 通过（21.1 秒），`npm.cmd run package:desktop` 成功；随后用新发行 EXE 跑 `scripts/smoke-closeout-desktop.mjs`，打包桌面、中文隔离数据目录、Bot 生命周期、可选依赖、Markdown 预览和 Playwright MCP HTTPS smoke 均通过，退出码 0。

| 同口径单次采样 | 起始源码快照 | 本轮最终完整回归 |
| --- | ---: | ---: |
| 0/6/12 实际包的普通聊天工具/序列化字符 | 均 11 / 3156 | 均 11 / 3156 |
| 按需研究调用工具/字符 | 24 / 9074 | 24 / 8346 |
| 12 包冷重启 | 621 ms | 787 ms |
| 95 合成插件重启 | 3075 ms | 1759 ms |
| 合成插件冷/热调用 | 331 / 38 ms | 210 / 31 ms |

5/35/95 合成规模分别有 99/189/369 个授权工具，全 Schema 34586/61406/115046 字符，普通聊天均只暴露 11 个工具/3156 字符。墙钟数据受运行负载影响，不作优化幅度或稳定性能承诺。

最终真实后台采样：34 次确定性模型调用，2 次 Goal 成功、2 次撤权阻塞、1 次缺依赖阻塞，Automation 4 次成功/1 次缺依赖失败，共 10 个 job 结束；6.17 秒、77 个样本、峰值宿主 RSS 约 181 MiB，宿主 CPU 增量 0.219 秒；Python 峰值在途 1 个，结束 0 个，队列未完成 0，`verifiedClear=true`，停止后无复活。SQLite 主文件从 4096 到 1118208 字节，WAL 从 1050632 到 4136512 字节，日志 225 字节不变。CPU/RSS 仅宿主 Node，子进程只采集数量；这不是长时间生产压力或整棵进程树性能证明。原始结果在 `build/v19-plugin-worker-stress.json`，不提交测试数据。

## 真实任务复测入口

1. 在现有主聊设置确认可用模型及既有分享范围；本机 Codex 需由用户正常登录。保留已有模型选择，勿为验收新增付费服务。
2. 设置→插件与 Skill→默认可选插件库，暂存所需包并集中核对当前摘要、权限和配置。Python、FFmpeg、rclone/restic 或 UIA 依赖按实际需要准备；网络研究沿用已有搜索配置。先授权一个独立测试目录。
3. 用主毛球/内部小毛球执行“小型 CSV 汇总、PNG 图表、中文报告与 PPTX，核对附件和计算结果”；再用已配置真实搜索执行小样本来源研究、五份独立交付，逐份核对后再激活计划。不要委托外部工作 Agent 来代替本插件验证。
4. 新建一条显式选定插件和工具的 Goal/Automation，核对当前摘要、后台目录和来源 revision，实际运行一次；撤权后应阻塞。通过项目/目标范围停止，检查 `verifiedClear`、无待运行队列及停止后无新轮次。文档中的测试入口可复现工程链路，不能替代这个真实模型复测。

## 成品与远端交付

本地桌面包：`E:\xiaomaoqiu\dist\Xiaomaoqiu-win32-x64\Xiaomaoqiu.exe`。`dist/` 只保留这一份完整包，旧包已留档到 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261205-020646`。随包包含 12 个插件，`local-workbench` 为 1.0.2；使用新 EXE 的 Electron 45.5.0 / Node 24.22.3，在临时数据目录真实启动打包后的 server，验证 Bot 生命周期、依赖状态、交付物预览与 Playwright MCP HTTPS 流程并正常关闭。这是打包运行时与 UI/HTTP smoke，未宣称完成整个桌面 GUI 人工巡检。

本地插件成品：`E:\xiaomaoqiu\build\plugin-packs\`，恰好 12 个单包、2 个批次 ZIP 和 `plugin-packs.json`。旧 `local-workbench-1.0.1.zip` 已留档至 `backups/plugin-packs/before-closeout-20261205-012137/`，未混入当前成品。清单含逐文件 SHA-256、来源/版本、SDK/能力、依赖、权限和安装内容摘要。两次独立构建逐字节一致，LF/CRLF checkout 摘要一致；干净宿主从实际 ZIP 安装、旧 `679b548` 升级/撤权/回退均通过。

远端入口：[Workbench checks](https://github.com/HatayaMisuzu/maoqiubot/actions/workflows/check.yml)。该工作流在成功检查后上传 `maoqiubot-v19-plugin-packs`，保留 30 天，包含上述 15 个文件。实际提交 SHA、运行结果和本次 artifact 的直达下载链接随最终交付回执提供；仅有工作流配置不算远端分发成功。没有覆盖正式 release 或启用生产自动更新。

批次 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| maoqiubot-v19-plugins-batch1.zip | 953eb34a4dc3315066bfa159787ab94513bbcefa7a84f400e39a99f49c2bd12e |
| maoqiubot-v19-plugins-batch2.zip | 7cc5a0b5d73a64d42e5dfb07313dac4331a4e2d5975ec4cad71cf45ca489eb50 |

单包 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| data-lab-1.0.2.zip | 9718f89f7f572e9399ba4cc449edd905b2dc85245604081bb170e4a8f3e81e81 |
| document-studio-1.0.1.zip | 8d96fb3c1c5033823d7f04b5c9bcaf95f1a08d5f1a1a88f5a00c718f542b52bd |
| file-workbench-1.0.1.zip | a5cf89664d1976e80cbbf8c605d3bdcf72a43beb4cc765f2fbafb5c174878276 |
| local-workbench-1.0.2.zip | f0182fd0b13974fec6c657f7fdf1ca30f76ea180e84b9978618b1fd84fc45eaf |
| repo-workbench-1.0.2.zip | 4c35dbc9591a807967385dcd5d8550dc3a79c21161e2a27d83862f876fa39327 |
| web-research-1.0.2.zip | 105a2897676083cda8bff631d8202f856a977df798e6b4b3c31ab16d4438fc79 |
| extension-hub-1.0.1.zip | aff05ba9ebbd58cb9ad17771db73f40ae452f1c8ae845e4788f0144091a27594 |
| media-lab-0.1.2.zip | ddfc79adb14c408406bab1923dd16e6fde3dc3a436f434605dc08db76af8f9ae |
| personal-office-0.1.1.zip | 3e3d57dd6c894a6c2d95aad97c86843031643a7e510f63be688a7bbc1feb6515 |
| service-connect-1.0.1.zip | 8300d4ef9ae9c15eed43b6a1846096e583a6e6404a8e93a00fb3372d44eb1d67 |
| storage-recovery-1.0.3.zip | ce9ac08e436c796d6d46bfca9a8c256e9a42219e98a686fd718759dcf5e8b5e9 |
| watch-notify-0.1.1.zip | ca9267714ee5fbd4274b6bb93cb2e03caf01db569e7021d0d99716e450fbc1c1 |
