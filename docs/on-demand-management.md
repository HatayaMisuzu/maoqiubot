# 按需托管与项目空间

## 使用入口

在主聊中说明这次委托的范围。一次性托管与长期订阅分别授权。

| 示例 | 操作与结果 |
| --- | --- |
| “上次兼容性做到哪了？先别改。” | 主聊按项目、任务、工作话题与交接只读查找。有多个同等匹配对象时先选定。 |
| “把下面这段原样交给 Codex，做完转给我。” | 普通委派使用 `task_delegate` 的 `verbatim`，默认通知结果。 |
| “这次由你安排，验收后把补丁给我，不安装。” | 主聊通过 `goal_manage` 建立一次性托管。到「自动化 → 持续目标 → 查看详情」核对终点、检查点、依赖、原话题和验收依据。 |
| “剩下的你接着管。” | 先检查原委派。尚在途且归属可核对时按原任务 ID 接管，不重发。详情页的「交回普通委派」停止后续调度，保留原运行。 |
| “长期收集免费模型活动。” | 使用动态空间和对应日程。按渠道、权益、适用条件、活动期区分条目，领取状态、忽略和备注随更新保留。 |
| “先放着。” “这个长期项目停了。” | 在项目首页选择暂停或封存。可在目录按名称、别名和 ID 查找。查看不会恢复，明确重新启动时只恢复此次暂停且版本仍匹配的安排。结果未知时先核对。 |

托管管理模型须是独立工作资源。执行者可直接指定，也可从授权集合按已启用的资源中心匹配。任务板启用时关联目标，Goals 负责推进。默认没有中途检查点。阶段编号从 0 开始，只有改变后续决策的阶段才列入检查点。并行写入须声明互斥范围或依赖。范围声明用于规划，实际访问仍依赖执行者和工作区权限。

按目标配置文件、测试、指标或模型评估规则。文件可读只证明可读取，不能代替测试。缺失可信命令回执时保留未核实状态。无自动规则的条件需要所有者核对。模型判断不能单独作为托管交付凭据。

自身维护先用 `workbench_self_diagnose` 排查。设置问题可走已有试用及撤回。工程问题在项目主聊使用 `workbench_optimization_manage` 的 `engineering_candidate`，提供原目标、失败测试回执、单独的干净 Git 工作实例、诊断和工作模型。候选为 `candidate.patch.txt`，受现有授权读取范围及 64 KiB 文本限制。候选验证与安装分开，正式切换仍走独立宿主的候选校验、备份、迁移试验及回退。

## 隔离验收索引

基线为 `1543da15023d73622656069b6037634fc3893014`。下表中的模型均为测试替身，原生连接器使用协议回放。未向付费服务发送请求。

| 场景 | 测试位置与观察 |
| --- | --- |
| T01 | `test/context-focus.test.mjs` 的五轮普通请求各一次调用，无额外立项。备忘只保存一条 note。 |
| T02、T06 | `test/managed-native.test.mjs`、`test/goal-guards.test.mjs` 覆盖原样转交、接管与释放、审批、旧版本及未知投递。 |
| T03 | `test/goal-engine.test.mjs` 中 0、1、2 个检查点分别调用管理替身 1、2、3 次，含最终验收。前两项收齐后才派发第三项。重复回执新增 0 次派发。`test/goal-guards.test.mjs` 覆盖三类例外和写入冲突。 |
| T04、T05 | `test/managed-native.test.mjs` 模拟两小时 100 条进度，额外管理调用、控制消息、日程轮次和重复派发均为 0。覆盖 Codex、DSH、Hermes 分片与重开。 |
| T07、T08 | `test/context-focus.test.mjs` 覆盖同名、误选最近话题、压缩、重开、个人临时查阅、遗忘和索引。 |
| T09、T10 | `test/v18-stage1-dynamic-space.test.mjs` 模拟两年，封存后 0 轮次、0 调用，明确恢复 1 份安排，0 补跑。含共享执行者与未知结果核对。 |
| T11、T12 | `test/goal-guards.test.mjs`、`test/goal-engine.test.mjs`、`test/workboard-model-hub.test.mjs` 覆盖同范围稳定键、例外、到期、版本、撤回、假回执、无进展和原任务修复。 |
| T13 | `test/multibot-lifecycle.test.mjs`、`test/workboard-model-hub.test.mjs`、`test/goal-engine.test.mjs` 覆盖岗位与资源、托管分工及依赖。 |
| T14 | `test/goal-guards.test.mjs` 在临时 Git 目录生成补丁，原命令退出码由 1 变 0，原文件未变。`test/runtime-efficiency-and-upgrade.test.mjs` 覆盖隔离安装迁移失败后旧版本和数据库恢复。 |
| T15 | `test/db-maintenance.test.mjs`、`test/multibot-lifecycle.test.mjs` 覆盖迁移中断、重开和旧绑定。 |
| T16 | `test/context-focus.test.mjs` 的同一句“你好”，1 / 120 项目基线为 4972 / 10864 字符，修改后为 5391 / 5391，项目正文返回行数 0 / 0，错误标记 0 / 0，模型调用 1 / 1。`e2e/home-spaces-upgrade.spec.mjs`、`e2e/context-automation-goals.spec.mjs` 覆盖浏览器查阅及交还控制。 |

## 数据与回退

SQLite v26 通过现有事务新增可空的 `projects.lifecycle` 和 `goals.management`。旧任务没有托管约定，保留原有行为。升级前保留与旧程序匹配的完整数据备份。迁移中断会回滚。已升级后如需回退，先停止宿主并保留新库副本，再恢复旧程序和迁移前备份。不要手改版本号。回退不会撤销外部操作，未确认的投递先核对原运行及外部结果。
