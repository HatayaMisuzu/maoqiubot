# 多 Bot 收尾与工具扩展验收

2026 年 12 月 2 日 · Windows x64 · 审查基准 `main` 的 `aa7f2b0405a0bc4a0da4bccf87a9790bea47a44c`

本轮按执行文件复查实际仓库，在原有多 Bot、任务、插件及交付物模块上完成修复。数据库新增第 16 号迁移。验收使用隔离数据目录、可记录真实请求的模型测试服务、实际工具进程及部分真实 Codex 会话。用户库、用户插件配置和账号凭据均保留原状。

## R01–R15

| 项目 | 状态 | 实现与验证 |
| --- | --- | --- |
| R01 数据共享 | 已修复且仅本地验证 | 主体、Bot、实际模型、执行范围和本轮授权取交集。普通和后台入口、压缩、检索、嵌入及插件执行使用当前授权。测得禁发内容未进入测试服务请求，撤回授权中止可取消的调用。已送出的请求及已产生的副作用依照实际回执记录。 [主体计算](../server/chat/principal.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |
| R02 主体和资源范围 | 已修复且仅本地验证 | 后台小毛球按执行主体核对个人、项目、成员和关联资源。测试直接 ID、空范围、同项目显式参数、跨项目参数、主人的全局入口及共享成果。真实联机发现重复当前 projectId 会被误当成切换项目，已修复，并核对原主体保留、跨项目和模型禁发仍拒绝。 [工具授权](../server/chat/tools.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |
| R03 跨 Worker 执行占用 | 已修复且仅本地验证 | 共享 Bot 和话题占用，最早可运行的工作优先获得资格。真实并发请求中，同一 Bot 的直聊及后台任务串行，另一 Bot 和主聊仍可处理请求。测试释放、恢复和副作用防重。第三方供应商自己的并发配额没有逐家联机验证。 [占用控制](../server/chat/subbot-execution.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |
| R04 预算 | 已修复且仅本地验证 | 计划、Bot 和全局限制取适用的最小值。运行契约核对真实步骤、工具次数、硬预算以及恢复后成功工具不重放。压缩、嵌入等维护调用沿用各自独立的限制和统计。 [预算](../server/chat/budget.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |
| R05 主动协调 | 已修复，真实模型闭环未完全通过 | 小毛球问题、阻塞、交接和待验收事件进入持久协调队列。模型测试服务覆盖一条主聊创建两只小毛球、依赖派发、项目事实解阻、实际 DOCX 核验、后续任务放行、归档与汇总。真实 Codex 推进至资料任务完成和文档核验，最终任务回执超时，详见 V03。 [协调](../server/chat/coordination.ts) · [闭环用例](../test/multibot-specs-teams.test.mjs) |
| R06 权威项目规范 | 已修复且仅本地验证 | 项目规范独立于 Home 检索授权。没有传输权限或规范超预算时明确阻塞。普通、后台、原生首次派发和续接读取当前修订版。规范更新会标记受影响任务，按协调处理结果确认版本。 [规范](../server/subbots/specs.ts) · [原生分支用例](../test/upgrade.test.mjs) |
| R07 内外 Bot 双向通信 | 已修复且仅本地验证 | 通过实际 WebSocket 测试连接器验证组内双向投递与 ACK、续接、权限以及依赖放行。另用官方 Codex 验证了原生委派与同线程续接。真实混合小组、多供应商的双向联机仍未验收，详见 V03。 [小组通信](../server/subbots/teams.ts) · [原生任务](../server/tasks/index.ts) · [WebSocket 用例](../test/upgrade.test.mjs) |
| R08 执行和验收 | 已修复且仅本地验证 | 文件交付读取实际文件并核验格式与摘要，轻量结果沿用正常回复。缺失文件进入待验收，工具实际拒绝写入后标记部分完成，依赖尚未满足时保留等待状态。 [交付核验](../server/chat/delivery.ts) · [闭环用例](../test/multibot-specs-teams.test.mjs) |
| R09 关联、去重和因果 | 已修复且仅本地验证 | 消息去重绑定真实主体和作用域，核对组成员、任务、运行和回复对象。持久因果限制循环唤醒，回执区分等待确认、已投递和失败。 [协作队列](../server/subbots/teams.ts) · [消息用例](../test/multibot-specs-teams.test.mjs) |
| R10 共享运行逻辑 | 已修复且仅本地验证 | 直接和后台执行复用主体授权、有效预算与并发控制，仍各自保留正常入口和模型兼容逻辑。 [主体](../server/chat/principal.ts) · [占用控制](../server/chat/subbot-execution.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |
| R11 临时小毛球 | 已修复且仅本地验证 | 已验收且没有剩余义务时自动归档。验证未完成工作继续保留、恢复后历史可访问，以及先归档再删除的既有流程。 [生命周期](../server/subbots/index.ts) · [生命周期用例](../test/multibot-lifecycle.test.mjs) |
| R12 交付物版本与编辑 | 已修复并实测 | 生成并回读中文多章节 DOCX、PDF、XLSX，测试段落、工作表、版本冲突和指定历史版本恢复。Pandoc 产出的 PPTX、HTML 经独立提取回读。原生 PDF 用 Poppler 渲染并检查中文。可编辑格式从带结构化源的版本开始支持，旧附件仍可核验与下载。 [交付物](../server/deliverables/index.ts) · [文档测试](../test/v16-document-tools.test.mjs) |
| R13 MCP 客户端 | 已修复并实测 | 官方 SDK 连接本机 stdio、Streamable HTTP 及上游本机 Playwright。验证真实发现、调用、回执、退出、取消、更新与权限变更。详见 T01。 [MCP 接入](../server/plugins/mcp.ts) · [协议测试](../test/mcp-plugins.test.mjs) |
| R14 Playwright MCP | 已修复并实测 | 实际 Edge 访问隔离测试站和允许的公开 HTTPS 地址，验证动态内容、受确认表单、真实 PNG、会话隔离和内网拒绝。详见 T04。 [浏览器接入](../server/plugins/browser-mcp.ts) · [浏览器用例](../test/mcp-plugins.test.mjs) |
| R15 压缩与索引 | 已修复且仅本地验证 | 压缩和向量索引按 Bot、项目、实际模型与有效授权工作。测试不同模型配置、撤权、附件过滤和在途请求中断。权威规范继续独立注入，旧跨范围历史在召回时重新核对。 [压缩](../server/context/compaction.ts) · [索引](../server/context/index-store.ts) · [运行契约](../test/multibot-runtime-boundaries.test.mjs) |

## T01–T08

| 项目与上游 | 状态 | 版本、位置、权限与回执 |
| --- | --- | --- |
| T01 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | 已修复并实测 | `@modelcontextprotocol/client` 2.4.0，Apache-2.0，随应用安装。stdio 子进程和本机 Streamable HTTP 测试服务均完成发现和真实调用，覆盖分页、取消、撤权和重连。通用自定义服务限本机所有者配置和使用。服务器声明的只读标记不授予安全权限。 |
| T02 [MarkItDown](https://github.com/microsoft/markitdown) | 已修复并实测 | 0.1.9，MIT，隔离 Python 3.13 x64 venv，验收安装在 `build/document-tools`，扩展页默认安装到数据目录下的 `document-tools`。`document_read` 实测中文 PDF、DOCX、PPTX、XLSX、HTML。主聊经模型测试服务触发实际提取。纯图片 PDF 显示需要 OCR。 |
| T03 [ripgrep](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0) | 已修复并实测 | 16.0.0，MIT 或 Unlicense，验收安装在 `build/document-tools`。`local_files_search` 实际搜索含空格的中文路径，回传行号，验证忽略规则与固定文本降级。扩展页接口在独立目录实际安装并卸载，原发行目录保留在归档中。 |
| T04 [Playwright MCP](https://github.com/microsoft/playwright-mcp) | 已修复并实测 | 0.0.86，Apache-2.0，随应用安装，调用本机 Edge。真实站点测试记录到表单请求和 PNG 附件，公开 HTTPS 请求以实时网页内容核验。所选工具按项目、授权和隔离浏览器上下文执行。只读浏览限定至所有者登记的 HTTPS 站点，提交另需写入站点授权和当次确认。任意 JS、文件协议、上传、下载用户路径及浏览器日常 profile 不开放。 |
| T05 [Pandoc](https://github.com/jgm/pandoc/releases/tag/3.14) | 已修复并实测 | 3.14，GPL-2.0-or-later，验收安装在 `build/document-tools`。`document_convert` 实测 Markdown 与 DOCX 双向、Markdown 到 HTML/PPTX，含中文、表格和来源，转换结果独立保存并回读。 |
| T06 [LibreOffice CLI](https://help.libreoffice.org/latest/en-GB/text/shared/guide/start_parameters.html) | 未完成真实渲染，适配完成待依赖 | 可选系统依赖，项目适配 `soffice` headless、独立 profile 和输出目录。本机未安装可用的 `soffice`，官方 MSI 的解包操作被执行策略拒绝。实测转换返回 503，原 DOCX 与版本保留。实际 Office 渲染、中文布局和并行配置隔离尚未验证。 |
| T07 [GitHub 官方 MCP](https://github.com/github/github-mcp-server) | 未完成实网读取，待授权 | 官方托管服务按只读最小工具集接入，另按所有者准许的仓库限制工具。真实产品配置成功，探测返回 401 待配置 GitHub 只读凭据，公开和私有仓库读取均未验收。未复制代理凭据。 |
| T08 [Context7 MCP](https://github.com/upstash/context7) | 未完成文档查询，当前网络阻塞 | 官方托管端点接受配置。本机 DNS 将主机解析到保留地址，产品探测返回 502 并拒绝连接，工具发现和文档查询均未成功。网页搜索仍可独立配置。 |

启用扩展不会自动授权所有小毛球。所有者可在「设置 → 插件与 Skill」配置、发现工具、勾选允许的工具和启用，在小毛球编辑页再次授予具体工具。测试产生的配置均位于隔离目录。 [插件用法](../plugins/README.md)

## V01 全量回归

已修复并实测。前轮已执行 `npm.cmd ci`；下列结果在本次收尾期间复核，最后的协调超时修复后再次运行全量单测及类型检查。

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npm.cmd ci` | 0 | 安装锁定依赖 |
| `npm.cmd run check` | 0 | TypeScript 检查通过 |
| `npm.cmd run check:unused` | 0 | 未使用声明检查通过 |
| `npm.cmd test` | 0 | 最终 167 项，166 通过，0 失败，1 跳过；新增协调模型超时、失败回执和敏感诊断不落库的回归 |
| `$env:MAOQIU_E2E_BROWSER_CHANNEL='msedge'; npm.cmd run test:e2e` | 0 | 37 项通过，覆盖扩展页配置、发现、工具授权、停用与卸载 |
| `npm.cmd audit --audit-level=low` | 0 | npm 未报告依赖漏洞 |
| `git diff --check` | 0 | 差异格式检查通过 |

唯一跳过的测试要求类 Unix 的 `SIGTERM` 行为。Windows 的 Agent 停止、取消和连接恢复由其他已通过的测试覆盖。 [平台条件](../test/connector-recovery.test.mjs)

## V02 迁移与 Windows 成品

已修复并实测。增量迁移验证 v14 到 v16、v15 样本附件到版本记录、重复初始化、备份恢复和异常回滚。另用基准提交的实际 v15 源码生成独立数据库与中文 DOCX，新程序迁移至 v16 后独立读回并比对原文件字节。备份包含 MCP 连接配置和许可，只保留密钥变量名，恢复后保持停用以便所有者复核。用户正式数据库保持原状。

Windows 发行包位于 `E:/xiaomaoqiu/dist/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`。包内复用了 `build/agent-manager` 的已构建辅助程序和两份许可文件。打包器会先检查新包，将前一个包移入 `E:/xiaomaoqiu/backups/desktop-packages`。回退时先从托盘退出应用并关闭 Agent 管理窗口。对已迁移的库使用升级前备份恢复到独立数据目录，再由对应旧版本打开。

`npm.cmd run package:desktop` 退出 0，`dist` 只含最新完整包。成品检查发现打包筛选漏了文档安装器和读取器，已修复并加入强制资源校验。将成品复制到含中文和空格的便携目录，在隔离数据、桌面和 Agent 配置下执行 `node scripts/smoke-closeout-desktop.mjs <EXE 路径>`，退出 0。验证小毛球创建、归档和恢复，依赖检测，缺少 Python 和 LibreOffice 时仍能预览 Markdown，成品从上游 Playwright MCP 发现并执行公网 HTTPS 导航，以及正常退出。 [成品烟测](../scripts/smoke-closeout-desktop.mjs)

最终收尾重新生成 Windows 成品，并通过中文便携路径的全部烟测；最后的同项目路由修复再次打包并通过成品烟测，包内对应源码与工作区比对一致。上一个包自动归档至 `backups/desktop-packages/Xiaomaoqiu-win32-x64-20261202-020112`。本轮未重新编译外接 Agent 管理程序，沿用已有的构建产物与许可文件。

## V03 真实模型和原生 Agent

| 场景 | 结果 |
| --- | --- |
| 官方 Codex | `node scripts/smoke-live.ts` 最终退出 0。实际握手、主聊委派、工作线程回复、原生同线程续轮、新话题查询旧任务且无额外工作运行均通过。主聊实际调用计算工具、读取授权文件，经独立原生进程复核会话目录和导入。初次在跨话题只读查询超时，烟测补上任务 ID 和待审批、预算暂停诊断后复跑通过。 |
| 真实 Codex 双内部小毛球 | `node scripts/smoke-closeout-team.mjs` 退出 1，未完成整个自动闭环。实际创建两只小毛球、项目事实答复、资料任务完成、下游依赖放行均发生；文档任务实际创建并调用工具核验《联机协作报告》DOCX。独立回读确认 1970 字节、两个标题、正文 `TEAM_DOC_LIVE` 及 SHA-256 一致。随后等待模型最终汇报触及显式 300 秒单轮预算，任务标记失败。文档核验成功不能替代最终任务完成。隔离数据位于 `build/closeout-codex-team-MvsNs8`，严格失败断言保留。 |
| DSH | 隔离环境使用本机官方 `dsh.cmd --profile acp`，实际 ACP 握手并登记在线，声明会话目录、导入和恢复能力。尚未调用推理或续轮。 |
| Hermes | 隔离环境使用官方 Hermes Agent 0.23.4，实际 ACP 握手并登记在线。F 盘日用启动器在隔离环境退出 1，实际登记为离线。尚未调用推理或续轮。 |
| 直聊与后台占用、内外混合小组 | 模型 HTTP 测试服务和原生 WebSocket 测试连接器验证了宿主流程。实际执行了本地检索、文档处理和浏览器工具。真实 Agent 参与的完整混合组和用户中途改题尚未完成实网验收。 |

本次收尾修正了协调器固定 60 秒提前截断本机 Codex 的问题：原生路径沿用 180 秒上限，配置模型使用其已设定超时；超时通知只保存安全错误类别，不保存原始诊断。续行明确使用已经收到的项目事实，避免重复提问，并正确标示本机 Codex 的工具能力。真实联机另暴露同项目显式参数误拦，已由定向边界测试验证修复；该联机进程启动早于此最后修复，因此不作为最终版本无权限误拦的联机证明。

首次接手复跑在默认 120 秒预算下已产生资料 DOCX，但续行最终汇报超时。之后在隔离验收中明确区分资料与文档任务，并将两只小毛球单轮预算设为 300 秒；产品默认预算未修改。最终源码的全量单测、类型检查、成品打包与烟测通过，完整真实模型任务终态仍未通过。最终日志保存在忽略目录 `build/closeout-unit-delivery.log`、`build/closeout-package-delivery.log`、`build/closeout-desktop-delivery.log` 和 `build/closeout-real-team-final.log`。
