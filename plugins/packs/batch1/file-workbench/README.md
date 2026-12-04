# File Workbench 1.0.1 / 文件与归档工作台

保留 `file_workbench__compare_manifests` 与标准 Skill；新增发行版受审查的真实文件后端。导入、启用、摘要授信、当前主体目录授权与 Python 就绪分别检查，不安装依赖，不建立全盘索引。

| 能力 | 原能力 | 当前宿主入口/覆盖 | 权限与回退 |
| --- | --- | --- | --- |
| 两份显式清单比较 | SDK 纯计算 | `compare_manifests` | 不访问磁盘 |
| 文件/哈希清单与重复项 | 独立 Python | `inventory` | 当前 readRoots；递归拒绝受保护资料和链接 |
| copy/move/rename 预览 | 独立内存计划 | `plan_batch` | 同一根 read + write；绑定主体、话题、当前包、真实 canonical 根及源摘要 |
| 执行与移动回退 | 独立计划执行 | `apply_batch` | 真实确认；5分钟一次性句柄；不覆盖；move/rename返回逆向计划 |
| ZIP 压缩/解压、可恢复删除 | 独立 Python | 仍为独立后端，暂未注册宿主写工具 | 不计为可直接调用；继续使用原独立测试，不自动放开破坏操作 |
| 普通文本读写/编辑 | 原有 Skill | 现有 `local_files_*` | 原权限边界 |

工具实际完整名均为 `file_workbench__<入口>`。所有者可配置绝对 `pythonExecutable`，否则使用系统 Python 3.12+；此安全子集只需 stdlib。读取、预览和执行不接受命令、Python代码、绝对文件路径或自报确认标志。

先授权专用工作区，调用：

```json
{"writeRoot":0,"operations":[{"op":"move","source":"original.txt","target":"arranged.txt"}]}
```

这是 `plan_batch` 的参数。审查真实预览后，以返回 `planId` 调用 `apply_batch`。成功移动返回 `rollbackPlanId`，在同一话题再次调用 `apply_batch` 可回退。跨话题、过期、已使用、目录授权改变或源文件改变的计划拒绝；重启后内存计划失效，必须重新预览。copy保留源文件，复制结果的删除不自动执行。

批处理使用独占新建，拒绝跨根与原件覆盖；每批最多30项，底层单文件32 MiB/总64 MiB。整批不是事务：取消或并发源变化可能留下已完成项，需要按真实回执/重新清单核对，不能自动重放不确定写入。回退也核验当前内容，不覆盖后来新增原路径。

应用路径检查拒绝UNC、ADS、设备名、越界、符号链接/junction、硬链接、凭据/应用私有目录。该机制不是 OS 沙箱，可信专用根不能有恶意并发换目录者。高级独立ZIP与恢复能力及限制见原 DEPENDENCIES.md、TEST_REPORT.md，不以独立测试冒充宿主接入。

本轮 Windows Node22.22.3/Python3.13 已通过真实主聊清单、预览、移动、回退、源变更、跨话题句柄与撤权测试，见 `test/v19-python-backends.test.mjs`。后台可按当前摘要/项目/工具显式授权只读清单，文件变更继续保留真实批准。停用或更新即撤回工具；升级不继承旧摘要后台授权；卸载及版本回退沿用插件管理器，不复活撤销权限。
