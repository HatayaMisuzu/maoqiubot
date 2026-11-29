# 小毛球 Bot 稳定性收尾

2026-11-29 · Windows 11 `10.0.22631` x64 · Node.js `22.22.3` · npm `12.0.2` · Electron `45.4.1` · Chromium Headless Shell

## 源码与验收范围

本轮从与远端 `main` 一致的干净工作树开始。基线和验收时的本地 HEAD 均为 `54fed3babe3230d6876fbf8757d2d2e06603de54`。本地验收使用该提交及下表列出的工作树改动，Windows 候选包中的运行文件已与改动后的工作树逐个核对。日志与冒烟脚本位于 `build/stability-closeout/`。

| 文件 | 改动 |
| --- | --- |
| `test/audit-regressions.test.mjs`、`test/worktree.test.mjs` | 用已存在目录的原生真实路径构造期望值，覆盖多级缺失尾目录、目录联接、`..` 和不同目录。 |
| `server/tasks/api-bots.ts`、`server/tasks/index.ts` | 把每轮最多派发 4 个 API Bot 指令改为整个服务进程共享 4 个在途槽位。槽位从开始派发持有至请求结算。取消及在途权限复核继续在满载时处理，项目解绑仅中止受影响的本地请求。 |
| `test/api-bot.test.mjs` | 用可显式释放响应的环回 HTTP 服务覆盖队列、撤权、取消、失败、超时及重启。 |
| `vendor/cc-switch/maoqiu.patch`、`.gitattributes` | 托管 CC Switch 使用工作台提供的目录保存设置。上游独立运行保留原设置路径。Git 属性仅应用于该 CRLF 补丁文件。 |
| `docs/stability-closeout-report.md` | 记录本轮源码、独立验证与发行状态。 |

## R01–R05

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| R01 Windows 路径 | FIXED / PASS | Windows 上用真实 NTFS 8.3 别名设置 `TEMP` 和 `TMP`，基线定向运行复现两处短路径预期值与长路径结果的断言失败。修正后同条件 12 项通过。生产路径规范化和工作树保护沿用原实现。Windows Actions 仍待本轮源码验证。 |
| R02 Hermes | FIXED / PASS（启动器、握手、接入、环回推理与续接） | 原日用启动器固定引用无法读取的 AppData 挂载路径，真实握手退出 1。修复后，日用 F 盘 `hermes.exe` 与 `hermes.cmd` 均为 v0.23.2，实际 `acp --check` 与协议 1 握手成功。新建隔离 profile 后通过真实工作台发现、连接测试、手动保存和连接器登记，两入口均在线。独立官方 v0.23.4 同时成功，旧 Python 3.13 shim 如实离线。独立模式通过环回 HTTP 完成两轮推理，重启连接器后续接同一原生会话。云端推理及日用 profile 的付费调用未执行。 |
| R03 Codex | PASS（真实初始化及合成隔离）；BLOCKED（真实身份） | 真实 Codex CLI `0.171.0-alpha.13.2` 在独立 `CODEX_HOME` 和工作区中以 `official`、`native` 分别交换 `initialize` / `initialized` 并干净退出。空白官方 profile 拒绝账号登记。原生模式通过真实 `config/read`、`account/read` 识别无认证的环回测试供应商。45 项定向回归覆盖重复应用、旧连接退出与回滚、错身份和旧范围回执、v11 迁移及旧绑定。实际双账号切换、云端推理与原会话续接需要获准的两组隔离身份。 |
| R04 API 工作 Bot | FIXED / PASS | 基线每 500 ms 的 tick 可再派发一批。环回 HTTP 回归复现第 5 个请求提前派发、重启后的取消指令滞留及项目解绑后请求继续运行。修正后两个 API Bot 的实际 HTTP 峰值为 4，额外命令保持 `queued`，释放槽位后按序派发。取消、Bot/模型权限变化、HTTP 500 和超时均释放槽位。项目解绑将该项目的已提交请求置为待核对，同一 Bot 的个人请求继续运行。关闭后已送出的请求重启进入待核对，取消请求保留失败回执，仅完整结束的运行记录用量。原生连接器独立派发。 |
| R05 回归及发行 | PASS（本地回归、候选构建与 EXE 冒烟）；PENDING（远端与正式包） | Windows 类型检查、单元/集成、浏览器 E2E、Git 差异检查均通过。候选包已实测主窗口、托盘驻留、API 请求限流、管理窗口及托管设置写入。正式发行等待授权。 |

## 命令实测

以下路径均相对 `build/stability-closeout/`。基线使用独立检出的审计提交和现有锁定依赖。37 个生产包版本均与锁文件一致，已安装浏览器覆盖 E2E，因此复用现有依赖和 Chromium 缓存。

| 命令或验证 | 审计基线 | 本轮工作树 | 日志 |
| --- | --- | --- | --- |
| `npm.cmd run check` | 退出 0 | 退出 0 | `baseline-check.log`、`final-check.log` |
| `npm.cmd test` | 退出 0，92 通过，0 失败，0 跳过，使用普通临时路径 | 退出 0，94 通过，0 失败，0 跳过，使用真实 8.3 临时路径 | `baseline-test.log`、`final-test.log` |
| `npm.cmd run test:e2e` | 退出 0，26 通过，0 失败，0 跳过 | 退出 0，26 通过，0 失败，0 跳过 | `baseline-e2e.log`、`final-e2e.log` |
| `node --test test/audit-regressions.test.mjs test/worktree.test.mjs`，真实 8.3 路径 | 退出 1，10 通过，2 失败，0 跳过 | 退出 0，12 通过，0 失败，0 跳过 | `r01-short-path-baseline.log`、`r01-short-path-final.log` |
| `node --test test/api-bot.test.mjs`，新增用例先跑原 worker | 退出 1，1 通过，2 失败，0 跳过。另独立复现项目解绑缺口，退出 1，2 通过，1 失败 | 退出 0，3 通过，0 失败，0 跳过 | `api-bot-before.log`、`api-bot-project-before.log`、`api-bot-after.log` |
| Codex 恢复、连接器、审计和迁移定向测试 | — | 退出 0，45 通过，0 失败，0 跳过 | `r03-regressions.log`、`r03-native-codex.log` |
| Hermes 定向测试及真实运行 | 原日用入口退出 1，隔离安装可以握手 | 3 项定向测试通过。修复后的日用入口退出 0，隔离 profile 的实际两轮环回调用及原会话续接成功 | `hermes-tests.log`、`hermes-native.log`、`hermes-final.log`、`hermes-model-standalone.log` |
| `npm.cmd run build:agent-manager` | 旧二进制在候选环境重现独立设置被写入 | 使用固定源码、补丁及锁文件干净重建成功，退出 0。另用独立 Windows Rust 测试运行实际设置路径逻辑，1 项通过 | `agent-manager-rebuild-clean-target.log`、`agent-manager-rebuild-integrity.log`、`agent-manager-settings-path-contract.log`、`candidate-manager-actual-write-baseline.log` |
| `git diff --check`、`git diff --cached --check`、`git status --short --branch` | 初始工作树干净 | 差异检查均退出 0，无暂存改动 | `final-git.log` |

GitHub Actions 的 Windows 工作流仍依次运行安装、类型检查、单元/集成与浏览器 E2E。下载的审计 SHA 日志显示安装和类型检查成功，`npm test` 90 通过、2 失败、0 跳过。两处失败都在比较 `RUNNER~1` 与 `runneradmin`。Chromium 安装和 E2E 跳过。远端 `main` 仍是审计 SHA，本轮工作树尚无对应的远端 CI 结果。 [基线 Windows Actions](https://github.com/HatayaMisuzu/maoqiubot/actions/runs/46146087860/job/140982360122)

## 本机配置与回退

- 根据本轮授权修复了 Hermes 的启动器。原 AppData 路径仍有挂载故障，日用启动器已重新指向可读的 F 盘运行时。Hermes 自己重新生成了本机 EXE，四个原 CMD 已留档于 `F:/C_Relocate/hermes/backups/maoqiu-hermes-launchers-20261129-203704/`。恢复原 CMD 会恢复启动器原先的引用。日用工作台原配置已指向修复后的 EXE，无需调整。Hermes 日用配置、认证、会话和工作台数据未调整。
- 新建 Hermes profile 的默认多路网关未登记该 profile，`session/new` 返回 `Gateway starting: deadline`，此时环回模型收到零个请求。只在新建测试 profile 启用 `gateway.standalone` 后，两轮请求和连接器重启续接均成功。日用根网关则已就绪，协议为 1，声明支持 ACP 会话创建，保留现有多路配置。详见 `hermes-raw-session.log`、`hermes-model-standalone.log`、`hermes-gateway-readonly.log`。自动审批拒绝清理仓库外的 `maoqiu-closeout-*` 测试 profile，隔离目录留存。
- 首次候选管理窗口测试中，上游 CC Switch 通过 Windows 用户目录读取了独立版设置，并扫描其他已经安装的 Agent 配置。隔离库中找不到独立版选中的供应商，启动过程清除了独立设置的 Codex 供应商选择字段。已获授权恢复原选择，核对该供应商仍在独立库中，按原字节保留其余设置，并将恢复前版本留在同一目录。详见 `cc-switch-standalone-restoration.log`。初次测试生成的管理数据库与原始日志已清理，保留两条脱敏窗口生命周期记录。日用工作台的数据未被候选包使用。后续测试给管理子进程注入上游 `CC_SWITCH_TEST_HOME`，以隔离其他原生配置。

## Windows 候选包

使用独立的 `MAOQIU_PACKAGE_OUT` 和 `MAOQIU_PACKAGE_ARCHIVE` 运行 `npm.cmd run package:desktop`，退出 0。候选入口为 `E:/xiaomaoqiu/build/stability-closeout/candidate/Xiaomaoqiu-win32-x64/Xiaomaoqiu.exe`。目录包含 x64 主程序、`resources/app/`、x64 `agent-manager.exe` 及两份第三方许可和声明文件。99 个运行文件与工作树逐字节一致，另核对清理开发字段后的 `package.json`。37 个生产依赖版本与锁文件一致。Agent 管理组件由固定的 CC Switch `754fed72d428c66c1e6ed45f38601ac25ded90c6` 与本轮补丁重新构建，x64 EXE 与 Rust 发布产物逐字节一致。详见 `candidate-package.log`、`candidate-inventory.log`、`agent-manager-rebuild-integrity.log`。

候选 EXE 使用独立数据、profile、工作区及连接器配置。实测主聊和侧聊通过环回模型回复，毛球之家可进入测试项目。Agent 设置、Bot 监控、隔离路径、合成 Codex 登记、模式切换、登录失败与重连正常。五个 API Bot 请求在多个 tick 中保持四个在途，释放槽位后第五个继续。打开真实 Agent 管理窗口，启动程序将测试用无效供应商的清理写入托管设置，模拟独立版设置文件逐字节不变。验证关闭窗口后留在托盘、再次启动同一 profile 恢复窗口、退出码 0 及已观察子进程退出。Windows 托盘菜单未点测。详见 `candidate-exe.log`。

重新打包时，前一个候选由脚本移至 `build/stability-closeout/candidate-archive/Xiaomaoqiu-win32-x64-20261129-205307/`，已核对归档中的原管理组件。`dist/` 保留正式包 `dist/Xiaomaoqiu-win32-x64/`，正式主程序校验值及目录条目保持一致。全量套件中的发行用例覆盖完整性检查、旧包占用、归档失败、发布失败后的恢复和跨盘复制校验。正式替换需先退出对应工作台与 Agent 管理窗口，再由现有脚本归档旧包。需要回退时使用归档的完整包，数据库使用兼容的升级前备份。详见 `candidate-archive-verification.log`。

## 候选验收时的发行状态

- 本报告记录提交前的候选验收。正式发行以本轮提交对应的 Windows Actions 结果及本地 `build/stability-closeout/formal-*` 发行日志为准。
- 候选包使用独立数据目录、连接器配置和 Electron profile。正式包的发布和实测结果另见发行日志。
- Codex 真实双身份切换、云端推理和续接需要获准的隔离身份及预算。
- Hermes 云端推理需另行使用获准的账户与预算。日用网关已就绪，模型调用验收使用隔离 profile 和环回模型。
