# 当前兼容与能力矩阵（1.0.2）

本表描述当前 v19 发行版的受控宿主接入。旧 hostApi=1 仍兼容普通扩展，但未实现 `controlledBackend` 的旧宿主会明确拒绝此版清单；不能仅凭 hostApi 数字推断新后端可用。

| 项目 | 当前事实 |
| --- | --- |
| 已接入安全子集 | 真实授权仓库只读查询 |
| 实际宿主工具 | `diff_summary, backend_status, repository_read` |
| Windows x64 | Node 22.22.3 的隔离真实宿主/聊天路径已测试；模型决策由 fixture 提供，文件/进程/网络/产物由实际后端执行。 |
| Linux/macOS | 旧独立后端测试可参考原源码与依赖说明；本轮新宿主适配未在这两个系统实机复测。 |
| 依赖与配置 | Git for Windows；拒绝有自定义hook/危险config或链接.git的仓库。 |
| 未接入/未验证/平台限制 | GitHub认证REST、写入/commit/push和worktree仍为独立受授权后端，不通过该只读宿主工具开放。 |
| 主体与权限 | 安装、启用、当前摘要授信、当前项目/小毛球、readRoots/writeRoots、网络、模型分享、后台显式工具授权分别检查。 |
| 后台 | 只读安全子集可在具体主体/项目/摘要和Tool白名单授权后使用；交互式或confirm工具不自动转为无人值守。 |
| 更新/回退 | 复用既有review/activate/rollback；新增能力不继承旧摘要授权，停用和撤权不被升级复活。 |

验证入口：仓库根运行 `node --test test/v19-node-backends.test.mjs`。该测试覆盖真实聊天发现→Schema→后端、实际附件回读、真实Automation/Goal内部小毛球以及负向权限。CLI测试需按锁定官方SHA安装外部测试工具；没有依赖时明确skip。单包原有测试保留在本包 package.json 中。

权限实现是受审查应用边界，不是恶意代码的OS级沙箱。生产账号、真实付费模型和外部通知未在该fixture中使用。
