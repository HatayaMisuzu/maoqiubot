---
name: file-workbench
description: 对已授权文件做清单对比、整理预演、归档和恢复规划，复用毛球现有文件工具；需要真实本地批操作或安全解压时识别当前插件桥接缺口。
license: MIT
metadata:
  host-api: "1"
---

读取和搜索使用当前范围内可用的 `local_files_list`、`local_files_read`、`local_files_search`；文本创建/编辑用 `local_files_write`、`local_files_edit`。归档到来源用 `local_files_archive`，打开与定位用宿主 `local_files_open`、`local_files_reveal`。先发现实际可用工具和其参数，不扩张授权范围，不通过 shell 或插件代码补出缺失权限。

用户给出两个包含 path/size/sha256 的清单时，可调用 `file_workbench__compare_manifests` 做纯计算：路径只是清单键，摘要必须来自实际文件计算或用户提供的信息，不能编造哈希。返回新增、移除和变化，说明清单的来源与时间。

批量整理先展示源、目标、操作类型和冲突；默认保留原件。涉及移除、覆盖或移动时，在宿主具备真实授权和执行接口后关联到批准的计划。不要把本包 C 后端示例当作已启用工具，不声称文件已经移动/删除/解压。宿主当前没有授权根/附件句柄桥接时，说明缺口并提供待执行计划。

已获准由操作者在隔离本地运行 C 后端时，操作语义和恢复限制见 [操作参考](references/backend.md)。文档内容理解交 `document_read`；文件整理不替代文档转换或数据分析。
