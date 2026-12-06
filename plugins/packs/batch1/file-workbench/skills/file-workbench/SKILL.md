---
name: file-workbench
description: 对已授权文件做清单对比、批量整理预演与执行，并核对来源、操作回执和恢复状态。
license: MIT
metadata:
  host-api: "1"
---

读取和搜索使用当前范围内可用的 `local_files_list`、`local_files_read`、`local_files_search`；文本创建/编辑用 `local_files_write`、`local_files_edit`。归档到来源用 `local_files_archive`，打开与定位用宿主 `local_files_open`、`local_files_reveal`。先发现实际可用工具和其参数，不扩张授权范围，不通过 shell 或插件代码补出缺失权限。

用户给出两个包含 path/size/sha256 的清单时，可调用 `file_workbench__compare_manifests` 做纯计算：路径只是清单键，摘要必须来自实际文件计算或用户提供的信息，不能编造哈希。返回新增、移除和变化，说明清单的来源与时间。

插件启用且依赖就绪时，`file_workbench__inventory` 生成真实清单，`file_workbench__plan_batch` 预览复制、移动或重命名并生成短期计划。`file_workbench__apply_batch` 只执行已授权的计划，目标同名时拒绝覆盖；用实际回执确认结果。涉及移动或重命名时，保留返回的回退句柄。

文档内容理解交 `document_read`。以当前目录中的工具 Schema 为准。
