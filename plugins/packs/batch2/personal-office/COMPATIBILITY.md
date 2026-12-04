# 当前兼容与能力矩阵（0.1.1）

本表描述当前 v19 发行版的受控宿主接入。旧 hostApi=1 仍兼容普通扩展，但未实现 `controlledBackend` 的旧宿主会明确拒绝此版清单；不能仅凭 hostApi 数字推断新后端可用。

| 项目 | 当前事实 |
| --- | --- |
| 已接入安全子集 | 账户隔离固定GET、本地草稿及日历冲突核对 |
| 实际宿主工具 | `backend_status, account_query, draft_mail, calendar_conflicts` |
| Windows x64 | Node 22.22.3 的隔离真实宿主/聊天路径已测试；模型决策由 fixture 提供，文件/进程/网络/产物由实际后端执行。 |
| Linux/macOS | 旧独立后端测试可参考原源码与依赖说明；本轮新宿主适配未在这两个系统实机复测。 |
| 依赖与配置 | 账户查询需所有者配置httpOperations及固定声明式GET；密钥仅使用宿主现有MAOQIU_PLUGIN_KEY_*引用。 |
| 未接入/未验证/平台限制 | OAuth/IMAP/SMTP/CalDAV/CardDAV未实现；无账号读取/发送生产验证。真实发送、删除、云端写入不开放。草稿是本地结果，不是邮件已发送。 |
| 主体与权限 | 安装、启用、当前摘要授信、当前项目/小毛球、readRoots/writeRoots、网络、模型分享、后台显式工具授权分别检查。 |
| 后台 | 只读安全子集可在具体主体/项目/摘要和Tool白名单授权后使用；交互式或confirm工具不自动转为无人值守。 |
| 更新/回退 | 复用既有review/activate/rollback；新增能力不继承旧摘要授权，停用和撤权不被升级复活。 |

验证入口：仓库根运行 `node --test test/v19-node-backends.test.mjs`。该测试覆盖真实聊天发现→Schema→后端、实际附件回读、真实Automation/Goal内部小毛球以及负向权限。CLI测试需按锁定官方SHA安装外部测试工具；没有依赖时明确skip。单包原有测试保留在本包 package.json 中。

权限实现是受审查应用边界，不是恶意代码的OS级沙箱。生产账号、真实付费模型和外部通知未在该fixture中使用。
