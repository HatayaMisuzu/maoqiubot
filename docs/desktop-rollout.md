# 毛球 Windows 分阶段交付记录

## 阶段 0　Windows 基线

2026-12-08 在 Windows 11 23H2（22631、x64、i7-12700H）验证。本地和远端 `main` 均为 `6a02775c1c2fd67b56b93ce98062ad12424ce8d1`，开始时工作区干净。实测桌面包为 `dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`，应用版本 `0.1.0`，Electron `45.5.0`，附带 Node `24.22.3`。桌面、服务端、模型适配、前端与网页插件的七个抽样文件与该提交一致。桌面包没有可查询的构建提交标识。

在仓库路径中的 EXE 默认使用 `<仓库根目录>/data`。该目录有 SQLite、一个聊天模型、Electron `safeStorage` 密文、插件状态和 Codex、DSH、Hermes 三类连接器配置。漫游配置下还有一套独立 `workbench` 数据。检查时未发现运行中的毛球进程或 `XiaomaoqiuWorkbenchHost` 计划任务。启动和负载测试使用新建数据目录及桌面配置，连接器为空。

| 项目 | 实测 |
| --- | ---: |
| 原桌面 EXE | 250,425,856 B |
| 完整解压包 | 372,993,513 B |
| Electron/Chromium 与内嵌 Node 等运行时合计 | 324,613,986 B |
| 业务资源及声明文件 | 3,849,087 B |
| 生产依赖 | 44,026,499 B |
| 随包插件及文档工具资源 | 503,941 B |
| 开发机单独的 Node 22.22.3 可执行文件 | 86,969,160 B |
| 用户桌面配置中的缓存 | 5,346,160 B |
| 历史桌面包（7 份） | 2,782,723,005 B |
| 完整包经 ZIP 压缩 | 159,182,936 B |

磁盘数字为文件逻辑字节。Electron 的 Node、V8 与 Chromium 编译进同一 EXE，无法从文件长度可靠地单独归因。现有安装没有业务增量下载入口。以 `d59d237..6a02775` 中三个变更业务文件为样例，单独打包为 19,629 B，仅作后续增量对照；当前分发形态仍是完整包。

三次使用全新桌面配置启动，直到设置按钮通过 Playwright 的可交互检查。启动用时分别为 7.269、3.879、3.814 秒，中位数 3.879 秒。测试逐次更换配置目录，保留了 Windows 的系统文件缓存。界面显示时工作集总和中位数为 591.1 MiB，私有内存中位数为 347.6 MiB。窗口隐藏到托盘时分别为 594.5 MiB 与 343.8 MiB。两种状态均为六个进程，分别取约五秒采样窗口，空闲 CPU 中位数折算为单逻辑核心的 0.00% 与 4.56%。工作集含共享页，短时间 CPU 样本只适用于后续同条件对照。完全退出原桌面会关闭同进程的宿主。

| 验证 | 结果 |
| --- | --- |
| `npm run check`、`npm run check:unused`、`npm run check:invariants`、`npm run format:check` | 全部通过 |
| `npm test` | 346 通过，0 失败，2 跳过。跳过项为 Windows 上不适用的 EPIPE 场景和开发依赖目录缺少 Electron 的固定 Node 诊断 |
| `npm run test:e2e` | 37 通过 |
| `node scripts/smoke-closeout-desktop.mjs` | 实际 EXE 启动、设置、子 Bot 创建与归档恢复、Markdown 结果、Playwright MCP 访问公开 HTTPS 页面、正常退出通过 |

现有代码已提供宿主锁、独立 HTTP 宿主和附着入口，附着入口的连接器管理、严格的安全停机和正式更新仍待接通。仓库中的自更新脚本有目录切换和备份原型，现有桌面启动未使用它，健康检查与 Windows 停机语义需重新核实。聊天、任务、自动化和长期目标分别已有检查点、回执或错过策略，断点和副作用恢复要按任务类型实测。当前账号的 Electron 模型密文迁移是独立运行切换的前置条件。

后续真实场景共用 `build/phase0-scenarios-6a02775` 的空测试仓库与 `input.txt` 测试文件。日常问答用短输入测真实模型，文件任务对该文本去重后另存，网页任务读取公开 HTTPS 页面，原生 Agent 仅在测试仓库中产出和修订，自动任务使用测试提醒，维护目标以该目录中的文件变化触发两次检查。验收分别读取真实回复、结果文件、浏览回执、原生运行编号、调度记录与目标时间线。

## 阶段 1　独立宿主预览

2026-12-09 验证了从 Windows 原生 `MaoQiu.exe` 启动全新的预览安装。固定入口启动独立 Node 宿主及连接器，Electron 按需打开和附着。托盘提供「退出界面」与「停止毛球服务」。退出界面后，实测 Electron 进程数归零，原宿主 PID 保持，计划提醒按时执行并写入回执。重新打开界面后可进入设置、创建并读取测试项目。

| 项目 | 原桌面包 | 独立宿主预览 |
| --- | ---: | ---: |
| 入口 EXE | 250,425,856 B | 2,208,768 B |
| 完整安装的逻辑大小 | 355.7 MiB | 约 441 MiB |
| 三次启动至设置可交互的中位数 | 3.879 s | 2.485 s |
| 打开界面，工作集总和中位数 | 591.1 MiB | 613.2 MiB |
| 后台工作集总和中位数 | 594.5 MiB，隐藏窗口 | 188.6 MiB，退出 Electron |
| 后台私有内存中位数 | 343.8 MiB | 135.7 MiB |
| 后台进程数 | 6 | 2 个 Node |

预览中独立 Node 宿主就绪的中位数为 1.834 秒。三次启动使用新的 Electron 配置目录，之后以 Playwright 检查设置按钮。预览后台 CPU 短时采样中位数为单核心的 0.00%。独立 Node 文件约 83 MiB，是完整安装增大的主要来源。业务版本共享运行时，生产依赖未变化时复用同一份目录。候选业务包的 ZIP 约 1.50 MiB，为本地制备产物大小。通过本地文件切换，尚无联网下载测量。

在隔离安装中修改前端与核心功能，使用同一 EXE 切换，在 HTTP 响应和前端文件中分别读到新结果。切换前已创建的项目继续可读，EXE、共享 Node 和 Electron 内容保持一致。故意损坏的候选无法通过预检，原程序和测试数据库保持可用。数据库版本相同的两份程序实际执行了回退和启动。

实测带新增 SQLite 迁移的候选在临时库应用迁移后被拒绝，旧宿主 PID、版本选择和现用测试库结构保持。同版本的在线切换和回退随后通过。

运行中的更新先用临时数据库验证候选，再暂停旧宿主接收业务请求和派发新任务。正在运行的任务继续执行，连接器继续落盘并确认回执。等待约 15 秒仍未达到安全检查点时，旧宿主恢复接单，可在任务完成后重试。旧宿主正常退出后，候选以暂停接单的状态检查实际数据库、前端和连接器，检查通过后恢复服务。候选尚未接单时启动失败，可以在确认其退出后重新启动上一个同数据库版本的程序。正在打开的旧界面会退出，可用同一 EXE 重新打开。

Windows 隔离预览实测了原生任务未结束时延后更新、超时后旧 PID 恢复接单，以及等待原生任务和主聊完成后成功在线切换。两轮调用分别只执行一次，原生事件队列已清空，命令最终回执在连接器 SQLite 中标记为已确认。候选通过临时盘预检、在现有测试数据目录启动失败时，同一 EXE 自动重新启动上一可用版本，测试项目继续可读。连接器定向测试还验证了事件已确认、命令最终回执尚未确认时仍拒绝交接。

独立候选实测将 `fflate` 从原安装的 `0.8.3` 切换到测试锁定的 `0.8.2`，随后用同一 EXE 恢复原版本和依赖，测试项目继续可读。缺少依赖时，制备失败的候选未发布，已暂存候选的检查失败也保留旧宿主 PID 和版本选择。只变更开发依赖的候选复用了同一份生产依赖目录。本次不同生产锁额外占用约 41.96 MiB 依赖文件及 4.18 MiB 业务文件，旧依赖目录继续供回退使用。

单独验证了运行时更新。在隔离预览停止后保留旧运行时，再运行官方 Node 24.23.0 和 Electron 45.6.2。原 EXE 通过原生窗口、后台提醒、连接器握手和项目读写测试，回退到 Node 22.22.3 和 Electron 45.5.0 后仍能读取同一测试项目。EXE 的 SHA-256 保持一致。[Node 24.23.0 发布记录](https://nodejs.org/en/blog/release/v24.23.0) · [Electron 45.6.2 发布记录](https://github.com/electron/electron/releases/tag/v45.6.2)

从同一 Windows 预览入口启动独立宿主，使用当前已登录的本机 Codex 完成了一次只读主聊和一次经官方 `app-server` 的原生 Agent 任务。两次回复均从预览库读回，原生任务的隔离工作区保持为空。

Windows 实测通过「执行实例与工作区」保存新实例并点击「测试连接」。独立宿主启动了新一代连接器，隔离 DSH 夹具完成 ACP 握手，宿主 PID 保持。原生任务运行期间发起重启返回 409，连接器代次保持。

后台通知由独立宿主通过 Windows 通知接口发送。使用开始菜单快捷方式注册预览安装的 AppUserModelID。实测快捷方式注册、查询、测试和移除，Windows 返回 `DisabledForUser`，当前账号的 `ToastEnabled` 为 `0`。后台提醒的毛球回执已验证，Windows 弹窗的实际送达仍需在启用通知的环境验证。[Microsoft 的桌面通知文档](https://learn.microsoft.com/en-us/windows/win32/shell/quickstart-sending-desktop-toast)

同一 EXE 还验证了 `file-workbench` 从 `1.0.2` 更新至隔离验收版 `1.0.3`。暂存新摘要时保留已启用版本，审查并授权新摘要后才替换并注册工具。实测修复了休眠插件升级时的工具名冲突，并补了候选加载失败后保留旧工具的回归测试。

用真实 Windows Electron 为测试值生成旧格式的主凭据和请求头凭据，实测在同账户下迁移为 Windows DPAPI，验证可以解密、重复迁移安全，且源配置和测试源密文保持一致。后续也在隔离目录实测了现用 `chat-model-keys.json` 的真实 `electron_safe_storage` 凭据副本迁移（详见阶段 6）。

使用现有备份工具完成隔离预览数据的离线备份与恢复。恢复后的 SQLite `quick_check` 返回 `ok`，独立宿主测试项目可读，访问令牌未进入恢复目录。

加入交接逻辑后，`node --test --test-concurrency=4 'test/*.test.mjs'` 为 348 通过、2 跳过，`npm run test:e2e -- --workers 2` 为 37 通过。补上候选源码来源展示后，再次运行了独立宿主和在线更新的 Windows 冒烟检查。类型、未使用声明、仓库不变量和格式检查通过。

接通独立宿主设置和后台通知后重跑全量检查，Node 测试 348 通过、2 跳过，浏览器端到端测试 37 通过。

### 复测预览

- 在 Windows x64 上执行 `node scripts/install-preview.mjs <仓库 build 下尚未存在的绝对路径> [go.exe]`（正式安装到外部独立目录时显式附加 `--allow-external`）。首次制备使用目前仓库锁定的 Electron 和生产依赖，安装目录内包含所需运行环境。
- 双击 `MaoQiu.exe` 打开预览。托盘可退出窗口或停止服务。命令行支持 `background`、`close-ui`、`status` 和 `stop`。
- `node scripts/smoke-installed-preview.mjs <空白连接器配置的预览绝对路径>` 复测启动、后台定时提醒、释放 Electron、重新登录、保存连接器设置、ACP 握手和项目读写。
- 在经确认的候选源码目录按锁安装依赖，然后执行 `node scripts/install-preview.mjs --stage <预览绝对路径> <候选标签>`，再用安装目录中的 `MaoQiu.exe update <候选标签>` 激活。用 `status` 核对运行情况。同数据库版本、支持交接协议的前一版本可用同一流程切回。生产依赖变化时会准备独立目录，切换 Electron 或 Node 运行时需另行制备预览安装。
- `MaoQiu.exe candidates` 列出已暂存的本地候选和源码提交。若制备时含工作区改动，`source.dirty` 为 `true`，其中的提交号对应当时的 Git HEAD。
- `MaoQiu.exe notifications enable` 注册此安装的开始菜单入口。`notifications status` 查询状态，`notifications test` 向 Windows 提交一条测试提醒，`notifications disable` 移除该快捷方式。实际显示取决于 Windows 通知设置。
- `node scripts/smoke-installed-update.mjs <空白连接器配置的预览绝对路径> [使用不同生产锁已暂存的测试候选标签]` 使用本机模型和原生 Agent 夹具测试交接、回执与回退。
- 在预览宿主停止后，可用 `MaoQiu.exe migrate-credentials <旧 Electron 配置绝对路径>` 迁移已放入预览 `data` 的测试密文。该操作使用旧配置中 `Local State` 的临时副本和当前 Windows 账号，保留源配置和源数据。

### 正式使用前仍需验证

预览数据和程序留在独立目录。正式切换仍需要用现用数据验证备份恢复、凭据及 Agent 配置，以及确认启用通知时的实际后台弹窗。当前更新入口仅接受同数据库版本。后续有跨版本候选时，需对实际迁移在备份副本上另行演练。阶段 1 的正式验收仍待完成。

## 阶段 2　Windows 后台监督与恢复

Windows 计划任务以当前用户交互会话的普通权限运行固定 EXE。每套安装只运行一个监督进程，所有实际启动、停机和更新操作继续由安装锁和宿主锁协调。可在 `MaoQiu.exe status` 查看监督状态、PID 和重试时间。运行中的 `MaoQiu.exe diagnostics` 还显示 Worker 状态、错误类别及需要关注的运行、自动化轮次和目标数量。

一次实际的临时计划任务测试验证了从冷态启动、强制结束隔离宿主后的自动重启，以及同一提醒只补跑一次。期间在线更新切换到新版本，监督 PID 保持。主动停止后宿主持续暂停，显式启动恢复服务。卸载先停止宿主并等待监督进程退出，测试结束确认计划任务和进程均已清理。[Windows 任务计划程序的登录触发器](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasktrigger)

在隔离宿主崩溃前取消一条提醒及一个带计划触发的监控目标。经过崩溃恢复、在线更新、主动停止和再次启动后，已取消的提醒未生成执行记录，目标仍为取消状态，推进次数为 0。

连续四次宿主启动失败后，实测自动尝试停止，`status` 显示 `needsAttention`。修复测试故障后可显式启动。单独结束监督的固定 EXE 父进程后，旧后台监督退出，新监督接管原宿主 PID。

原生任务已写入接受记录后强制结束隔离连接器，独立宿主 PID 保持，连接器重新登记。原请求只出现一次，工作台与连接器均保存了待核对回执。另一条实测覆盖了活动原生任务导致停止被拒绝，监督随后保持启用。

通过独立安装与连接器之间的本机 TCP 代理切断连接。原生任务在断线期间完成，最终事件和回执已写入连接器数据库。恢复网络后，同一个宿主和连接器补送结果。工作台显示已完成，原生请求与结果各记录一次。

对包含待核对回执的隔离宿主执行在线备份和独立恢复。源宿主 PID 保持。恢复后的 SQLite 一致性检查通过，用固定 EXE 重新启动后仍可读取项目，连接器回执继续保持待核对。备份和恢复目录都未包含访问令牌或模型密钥文件。

Windows 计划任务在隔离安装中实际执行 `backup-daily` 并返回 `0`，生成包含独立宿主和本机连接器数据库的快照。重复执行复用当天快照，清理后保留 14 份每日备份，手动副本保留。停机状态下的手动备份和从每日副本恢复后读取项目均已通过实测。测试结束已注销临时任务。[Windows 任务计划程序的补跑和重叠策略](https://learn.microsoft.com/en-us/powershell/module/scheduledtasks/new-scheduledtasksettingsset)

宿主运行日志复用现有的脱敏和轮转逻辑，`host.log` 与 `host.log.1` 每份上限 1 MiB，Node 启动阶段输出另存到 `host-startup.log`。在隔离宿主中实测了日志轮转和内联认证字段脱敏。更新预检正常退出后会清理临时库，Windows 延迟释放 SQLite 文件时会重试，预检失败的宿主日志可记录到 `update-check.log`。缺少前端的失败候选、跨数据库版本候选和普通更新的预检目录均已验证清理。

类型、格式、未使用声明、仓库不变量及 Git 差异检查通过。全量 Node 测试 348 通过、2 跳过，覆盖主聊从已保存工具回执继续、子 Bot 的在途未知结果保护、后台任务重启恢复及自动化错过和重叠策略。此处的模型和时钟场景使用本机测试接口或受控时钟。

### 启停与复测

- 用 `scripts/windows-service.ps1 -InstallationDir <安装绝对路径> -Action install` 注册当前用户的登录任务。首次在当前会话运行时再执行 `-Action start`。
- `-Action status` 查询注册状态和宿主状态。`-Action stop` 安全停止宿主并保留暂停状态，直到用户显式启动。`-Action uninstall` 停止并移除登录任务。
- `node scripts/smoke-installed-supervisor.mjs <build 下从未启动的新预览目录>` 创建一次性任务，复测宿主崩溃恢复、版本切换和任务清理。
- `node scripts/smoke-installed-update.mjs <隔离预览目录> --connector-crash` 复测活动任务期间的安全停机和原生请求的待核对回执。
- `node scripts/smoke-installed-update.mjs <隔离预览目录> --network-drop` 复测网络中断后的原生结果和回执补送。
- 用 `MaoQiu.exe backup` 手动创建快照并返回目录，保存于安装目录的 `backups/manual`。迁移前先安全停止宿主并保存手动快照，再对副本做迁移试跑。
- 用 `scripts/windows-service.ps1 -InstallationDir <安装绝对路径> -Action backup-install -BackupAt 12:00` 注册每日任务，时间按 Windows 本地时区。用户登录后由 Windows 处理错过的触发。`backup-status` 查看下次执行时间和上次结果，`backup-uninstall` 注销计划任务。也可随时手动运行 `MaoQiu.exe backup-daily`。
- 用 `node scripts/backup.ts restore <快照目录> <新的恢复目录>` 检查并恢复备份。备份排除访问令牌、模型密钥和自定义 MCP 可执行参数，同时保留插件配置供重新确认。恢复后的自定义 MCP 需要重新填写启动参数并启用。

Windows 实际重启并重新登录、休眠唤醒及完整的各类任务恢复矩阵仍待实测。正式使用的计划任务由用户显式注册。

## 阶段 3　主 Bot 工具与模型

主聊默认用已授权工具处理轻量任务。普通回复、使用工作台函数、明确委派分别沿用现有入口。配置为原生工具协议的模型也收到主 Bot 的执行和授权规则。工具目录与参数查询复用已有结构化能力。

常用能力分布在现有工具和扩展中。本地文件提供范围化列出、搜索、读取、编辑、写入及归档。Local Workbench 提供按已批准配方执行进程、读取输出、查询及取消。网页插件负责公开搜索和正文提取，Playwright MCP 提供已授权站点的导航和交互，下载仅在启用持久浏览器资料目录并授权时开放。毛球之家和任务工具继续提供资料检索、提醒及任务查询。

内置读页现在折叠同一地址的重复链接，并提取页面正文附带的参考链接。在 Windows 隔离安装中读取两页 W3C 资料，验证了设计指南可以发现其中的 WCAG 2.1 对比度说明。Playwright MCP 复用隔离安装的 Web 代理，打开了同一篇设计指南并返回可访问性树。切换到未授权站点被拒绝。使用当前本机 Codex 的主聊普通问答也已通过。[W3C 设计指南](https://www.w3.org/WAI/tips/designing/)与[WCAG 2.1 对比度说明](https://www.w3.org/WAI/WCAG21/Understanding/contrast-minimum.html)

同一隔离安装的本机 Codex 主聊实际读取测试笔记。联网超时后重试，两页均成功并保存了原始来源回执。验收脚本仅批准向隔离测试目录写入一个指定文件。主聊生成了 `build/phase3-mainbot-web/workspace/web-reading-d1121a63/contrast-checklist.md`。重新打开文件确认去重、两条来源和实验要求中的两个对比度门槛，核对原笔记逐字一致，来源会话无委派任务。

通用日期插件在独立宿主实际安装、升级和停用。升级增加的工具可立即发现并返回真实计算结果，停用后无法发现原工具，内置 Web 工具清单及宿主 PID 保持。模型端由本地协议夹具驱动。

模型兼容集成测试覆盖 OpenAI 兼容接口、Responses、Anthropic 和 Gemini 的工具回执与推理字段，涵盖限流后切换、流式分片、安全回退边界、长会话压缩及来源和权限保留。供应商 API 的原生流式工具、长上下文及额度故障仍需用已配置的代表性模型验证。

使用本机 Codex 手动压缩一条含 15 轮合成历史的隔离会话。保存的分段保留原消息引用、明确约束、唯一待复查事项及原始规范网址。宿主重启后，关闭历史自动召回的新一轮答复准确恢复了三项信息。记录在 `build/phase2-preview-current/workspace/context-b1a8e4fe/validation.json`。自动后台压缩仍需在模型资源中心登记独立的可用资源。

全量 Node 测试 348 通过、2 跳过。浏览器端到端测试 37 通过。另有 Local Workbench 与网页研究扩展定向测试 11 通过。

## 阶段 4　委派、验收和维护

在 Windows 隔离宿主中，主 Bot 使用已登录的本机 Codex 理解自然语言目标，直接创建了限定工作区的委派。真实 Codex `app-server` 绑定原生会话并读取了工作区中的测试文件。首轮在尝试提交通信回执时遇到沙箱拒绝，取消扩大权限请求后该轮中止。连接器现明确允许用原生最终回复交付结果，通信接口不可用时沿用已授权范围。

更新隔离宿主后，用现有任务 API 重新验证真实执行与修订。首轮原生回复返回源文件的核对代码。测试更新输入后，验收脚本按磁盘实际内容核对并标记为待修订。第二轮使用同一任务和原生会话，回复包含更新后的代码，通过复验，主聊收到验收结果。两轮运行及原生会话编号见 `build/phase3-mainbot-web/workspace/native-review-c46eac79/validation.json`。本次复验由脚本发起修订和提交验收结果，主 Bot 自动修订由现有集成测试覆盖。

在另一隔离宿主运行只读文件监控。静默检查没有产生模型轮次。两次真实文件更新各触发一次唤醒，本机 Codex 每次读取文件、回复本轮编号并回到等待。两个轮次分别保留文件内容摘要和回复。停止目标后再次更新文件，隔离宿主重新启动并经过一个调度周期，目标和计划继续保持停止，轮次仍为 2。记录见 `build/phase3-plugin-live/workspace/watch-37c9ded9/validation.json`。

委派后的验收、工具证据失败后回到同一任务和工作区、无进展时停止重试，以及 429 后重启并使用已授权备用模型，均通过当前仓库的集成测试。语义审阅只使用已授权交付物，缺少客观证据时保留待审。自动补证、休眠以及备用模型测试使用本地协议夹具或受控时钟。

## 阶段 5　项目资料与跨会话检索

在独立宿主中，把阶段 3 的实际检查清单归档为项目资料并关联来源，另存项目约束和待复查事项。删除一条旧备注后无法直接查询，无关项目的授权令牌访问来源和项目上下文均返回 403。

停机再启动后逐字读回附件，项目检索和可读导出仍能定位交付物。在没有原会话历史的新项目会话中，本机 Codex 真实返回了 `contrast-checklist.md`、现行约束编号和未完成复查编号。答案中没有已删除的备注。备份恢复、记录修订和跨项目隔离也通过了集成测试。

工作台的浏览器端到端测试覆盖从主聊到任务与工作会话、暂挂输入恢复、SSE 重连和项目范围内的草稿隔离。使用独立线程继续任务时仍需从所属项目进入，以继承该项目的权威规范与访问范围。

## 阶段 6　发布验收状态

2026-12-09，Windows x64，隔离安装基于 `6a02775c1c2fd67b56b93ce98062ad12424ce8d1` 加当前工作区改动。固定入口、同数据库版本切换和回退、宿主崩溃恢复、连接器断线补送、备份恢复、直接工具交付、原生任务修订和项目知识回读均有上述实测记录。

旧桌面包默认使用的仓库 `data` 已通过停机备份和隔离恢复演练。旧配置以 `.` 表示工作区，固定入口会从新的工作目录解析该路径。恢复时现沿用数据库中同节点、同适配器、同 profile 的实例已登记绝对路径。隔离候选 `handoff-4d8c4b8f` 从 `MaoQiu.exe` 启动，逐条核对旧主聊的 12 条消息。Codex、DSH 以原实例 ID 和原运行范围完成握手。用当前 Windows 登录中的 Codex 执行了只读任务，逐字核对并验收，宿主重启后旧主聊和已验收任务仍可读取。SQLite 完整性及外键检查通过，源数据库及配置文件逐字节一致。记录在 `build/phase6-migration-104fd2f8/validation.json`。

隔离备份未包含现用密钥，目标安装生成独立访问凭据。原 Hermes 配置已恢复。Windows 上的旧 `hermes.exe` 仍指向搬迁前 C 盘上已不可访问的 Python。使用搬迁后的 Hermes 源码和匹配版本的依赖，在隔离安装以新实例 ID 实测 ACP 握手，保留原绑定。首次派发发现 Hermes 将会话模型标识为 `custom:<模型>`，毛球自动将原生配置中的裸模型名作为切换指令发送，导致任务在推理前失败。现由 Hermes 采用原生配置的默认模型。回归测试也验证了显式切换仍走原审批流程。隔离探针记录位于 `build/ha-cefcb408/probe.json`。[Hermes ACP 文档](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp)

用固定入口更新隔离安装到 `phase6-hermes-native-default`。隔离 Hermes 使用其配置的本机 llama.cpp 和 Qwen3-4B 完成真实派发，主聊收到验收结果，连接器最终回执已确认。Hermes 会话和本机推理日志均有本轮用量。宿主重启后，同一隔离实例重新登记，任务保持已验收且只有一次运行。原 Hermes 配置及绑定保留，原实例仍离线。记录在 `build/ha-cefcb408/hermes-check-2676bed1/validation.json`。

对隔离安装 `build/phase6-stop-f3001d64` 运行 `node scripts/smoke-installed-update.mjs <隔离安装绝对路径> --network-drop --connector-crash`。断线期间，未确认回执继续阻止停止。重连后原生请求与结果各只有一次。配置冲突被拒且没有待确认回执时，同一个固定入口能正常停止宿主。

隔离安装接入 WSL 中临时运行的 SearXNG `2026.12.6+4101794`，使用启用 JSON 的搜索接口。实测将域名限制拼入 SearXNG 查询会漏掉目标 W3C 文档并返回其他网站。网页插件现保留 SearXNG 原查询，在截断结果前按实际 URL 的主机名筛选，接受指定域名及其子域名。回归测试覆盖外观相近的非授权域名。[SearXNG 搜索接口](https://docs.searxng.org/dev/search_api)

修复后的 `phase6-real-search-domains` 初测找到并读到 W3C 原文，模型重复搜索，文件交付超时。复验用显式步骤要求成功后进入下一步。真实本机 Codex 从 `draft.txt` 开始，用 SearXNG 限定 `w3.org` 搜索，读取结果中的 W3C 说明，并在批准后保存清单。逐项核对普通文字 4.5∶1、大号文字 3∶1、原始来源 URL、原笔记逐字一致及无委派。交付文件和工具回执位于 `build/phase3-mainbot-web/workspace/live-search-ffb56141/`。[W3C 对比度说明](https://www.w3.org/WAI/WCAG21/Understanding/contrast-minimum.html)

在 Windows 隔离候选接入 `llama.cpp` b13098 的 OpenAI 兼容接口，使用已校验的 Qwen3-4B Q4_K_M 权重。实际普通聊天产生多个 SSE 片段及用量；两步计算产生两个真实工具调用 ID，宿主分别执行并将结果按原 ID 回传。停止推理进程后网络实际拒绝连接，失败轮次未生成工具回执。初次恢复时模型重做了此前的只读计算；将新请求明确与旧任务分开后复验，模型在原会话准确回答新问题，未调用工具。隔离记录位于 `build/phase2-preview-current/workspace/model-b414a461/`。[llama.cpp b13098](https://github.com/ggml-org/llama.cpp/releases/tag/b13098) · [Qwen3-4B-GGUF](https://huggingface.co/Qwen/Qwen3-4B-GGUF)

将同一个本地模型登记为独立后台资源，主聊切回本机 Codex。测试脚本写入合成历史并预置压缩任务，正常启动的宿主 Worker 实际调用后台 API，登记用量并保存结构化分段。分段保留了原消息引用、约束、唯一未决复查编号及原始规范网址。证据为同目录 `background-compaction.json`。

另用两个独立的本地推理进程分别接入主聊和后台，测试脚本仅预置合成历史。实际发送普通消息时，主聊自然触发硬阈值，通过独立渠道压缩历史，保存原始链接和待复查编号后正常回复。后台渠道设为允许调用一次。第二个会话仍能正常回复，但受同一渠道额度约束，压缩明确失败，未产生新分段或调用备用模型。证据在 `build/phase2-preview-current/workspace/threshold-37456285/validation.json`。该测试验证毛球自身的额度控制。

| 发布验收场景 | 当前证据与待完成验证 |
| --- | --- |
| 固定入口和运行成本 | 阶段 1 实测独立 EXE 启动、真实聊天和连接器握手。入口为 2,208,768 B，退出界面后 Chromium 进程全部退出，宿主继续工作。分项用量参见阶段 1。 |
| 免打包更新和回退 | 阶段 1 实测同一 EXE 更新前端、核心与插件。候选无法在现有测试数据库上启动时自动回退，项目仍可读。 |
| 常驻、重启与通知 | 阶段 2 实测临时登录任务、宿主崩溃恢复和通知请求。系统重启、实际登录、睡眠唤醒和可见弹窗仍待验证。 |
| 主 Bot 直接工作 | 已实测主聊搜索、读取原始规范、整理内容并在获得批准后保存 Markdown。 |
| 外部 Agent 协作 | 阶段 4 实测本机 Codex 创建委派，原生会话执行并原地修订，验收结果回到主聊。验收脚本触发修订，自动修订另有集成测试。 |
| 长期维护和用户接管 | 阶段 4 实测文件监控按变化触发两轮。阶段 6 实测暂停后经过一个周期仍无执行，恢复后一次文件变化只推进一轮，停止后目标与计划跨重启保持取消。记录在 `build/phase3-plugin-live/workspace/control-f528799e/validation.json`。浏览器端到端测试覆盖暂挂输入和续接。 |
| 模型故障与恢复 | 实测 Windows 隔离宿主指定的 Codex 程序不可用时，主聊保留明确错误，未生成成功回执或文件。恢复正常启动后，真实 Codex 在同一会话读回历史编号，原失败操作未重放。记录在 `build/phase3-plugin-live/workspace/native-unavailable-d5f1eecb/validation.json`。本地 OpenAI 兼容 API 的多步流式工具、断线恢复、自动压缩和后台渠道额度已实测。用户实际配置的外部供应商及其限流响应仍待验证。 |
| 副作用保护 | 阶段 1 实测原生任务进行时延后更新，交接后两轮任务分别执行一次。阶段 2 实测断线后结果只补送一次，恢复数据库保留待核对状态。 |
| 长期记忆与资料 | 阶段 5 实测重启后的附件读回、项目隔离和独立会话复用。阶段 6 经固定入口更新后，原附件逐字一致，新会话的真实 Codex 仍能复用原交付文件名、约束和待复查编号。记录在 `build/phase2-preview-current/workspace/knowledge-0096dba3/after-update.json`。 |
| 数据恢复和正式切换 | 旧数据隔离恢复通过，Codex、DSH 保留原绑定，真实 Codex 任务重启后可读取。隔离 Hermes 已完成握手、派发、验收和重启读回。现用 `electron_safe_storage` 凭据副本已完成隔离迁移（`converted=1 -> 0`）、未迁移拦截、迁移后主聊读回 12 条消息及主 Bot 调用 `bot_desktop_status` 实测，且源数据与原 Electron `Local State` 经 SHA-256 逐字节核对未改；已迁移的 `xingchi` 外部渠道可正常解密并连通上游，上游返回“仅支持编程客户端、不支持第三方聊天客户端直连”。原 Hermes 启动器修复与正式入口切换待用户授权执行。 |
| 后台常驻观察 | 已实测单次触发与短周期触发。尚无阶段计划建议的七天实际使用记录。 |

本轮复查与加固补齐了独立宿主的桌面桥接能力（`bot_desktop_*`、`local_files_open`、`workbench/config` 桌面状态、Agent 模型模式同步及 Codex 供应商探测列表），同时保留 Windows DPAPI 凭据保护；修复了更新与监督进程竞态（`updating.json` 协调）、候选实库启动卡死时的回退与激活重试、关闭连接器超时兜底、交接期间运行中任务通信上报放行、重启后 `EPERM` PID 复用导致监督状态异常、计划任务卸载后残留暂停标记、未提交候选的 `dirty: true` 更新提示，以及正式外部目录安装开关（`--allow-external`）和本文档路径卫生问题。新增 `test/installed-host.test.mjs`（6 项）纳入 CI 单元测试。

在隔离目录 `build/audit-live-migration-624c6f41` 中完成了现用数据备份恢复与真实 `electron_safe_storage` 凭据副本迁移实测：迁移前独立宿主明确拒绝启动并提示先迁移凭据；`MaoQiu.exe migrate-credentials` 将 1 条现用密文转换为 `win_dpapi`（无明文落盘，重复运行幂等返回 `0`）；启动后读回原主聊 12 条消息与 3 个连接器实例，使用现用激活的本机 Codex 主聊实测自动发现并调用 `bot_desktop_status` 返回 `connectorRunning: true` 与 3 个实例；运行中手动备份与每日备份去重通过且未包含 `access.local.json` 与 `chat-model-keys.json`；`notifications enable/status/test/disable` 实测完成且已清理开始菜单快捷方式；所有现用源文件与原 Electron `Local State` 经 SHA-256 逐字节核对完全未改。

本轮全量验证：静态检查（`check`、`check:unused`、`check:invariants`、`format:check`、`git diff --check`）全部通过；Node 测试 354 通过、0 失败、3 跳过（Windows 上不适用的 EPIPE、缺少 Electron 发行运行时的固定 Node 诊断，以及桌面未聚焦时的 UIA 环境跳过）；浏览器端到端测试 37 通过；并在全新 Windows 隔离安装上复跑通过 `smoke-installed-preview.mjs`、`smoke-installed-update.mjs --connector-crash --network-drop` 和 `smoke-installed-supervisor.mjs`。隔离演练保留了现用桌面安装、系统代理和 Windows 登录任务。

待实机验收时，从隔离安装创建一条测试提醒并注册临时登录任务。Windows 重启后登录，以及睡眠后唤醒，分别核对宿主状态和触发记录，等待期间到期的提醒应各产生一条回执。`powercfg /a` 已确认当前机器支持 S3 待机，未启用休眠。当前 Windows 通知设置为关闭，弹窗验收需在通知启用时目视确认。若后续配置允许第三方直连的外部模型渠道，需补充核对真实请求、流式工具、供应商返回的限流和同会话恢复。正式入口切换安排在用户确认后执行。

### 实际使用与正式切换步骤

- 打开 `MaoQiu.exe` 进入工作台。只运行后台时用 `MaoQiu.exe background`。托盘的「退出界面」用于只关闭窗口，「停止毛球服务」用于安全停止宿主。
- 在任务详情查看工作会话、工具回执和待确认条件。通过任务控制接管或取消执行，通过目标详情暂停、继续或停止持续目标。
- 更新前用 `MaoQiu.exe backup` 保存副本。候选放入安装目录后，用 `MaoQiu.exe candidates` 查看版本，通过 `MaoQiu.exe update <候选版本>` 切换（若候选含未提交改动，输出会附带 `source.dirty: true` 提示）。当前同数据库版本之间可用相同命令切回上一版本。更新因活动任务延后时，等任务达到安全点再重试。
- 后台状态用 `MaoQiu.exe status` 查看，故障分类和待注意任务用 `MaoQiu.exe diagnostics` 查看。需要从备份恢复时，使用 `node scripts/backup.ts restore <快照目录> <新的恢复目录>` 检查副本，再在隔离安装验证配置和凭据。
- 正式安装到仓库外独立目录时，先退出旧桌面托盘并停机备份现用数据，再执行：
  1. `node scripts/install-preview.mjs --allow-external <正式安装绝对路径> [go.exe]`
  2. 用 `node scripts/backup.ts save/restore` 恢复数据到 `<正式安装目录>/data`（若需保留旧模型密钥，先复制 `chat-model-keys.json` 后执行 `MaoQiu.exe migrate-credentials "<APPDATA>/小毛球 Bot 工作台"`）
  3. 按需注册登录自启与每日备份：`scripts/windows-service.ps1 -InstallationDir <正式安装绝对路径> -Action install`、`start`、`backup-install`；按需注册通知快捷方式：`MaoQiu.exe notifications enable`（需在 Windows 设置中开启应用通知）。
