---
name: local-workbench
description: 查询本机系统摘要、定位已授权桌面窗口与文件，或规划需要宿主授权桥接的进程和 Windows UIA 操作。
license: MIT
metadata:
  host-api: "1"
---

系统诊断先调用 `local_workbench__system_summary`。输出只有系统、CPU、内存及 uptime；磁盘、进程与文件路径不在此 A 工具权限中。

定位可见应用用已有 `desktop_windows_list`，打开或定位文件用 `local_files_open` / `local_files_reveal`，沿用工具要求的目录授权和确认。Windows 之外窗口列表的“不支持”不能解读为没有运行应用。

插件启用时，从目录确认 `local_workbench__process_check`、`local_workbench__run_recipe` 和 `local_workbench__uia_operation`。进程检查只启停固定诊断进程；配方仅接收已配置的 ID；UIA 仅在 Windows 上对所有者授权的窗口和动作生效。

运行配方前确认授权范围和目标，按真实退出状态交付。由用户处理登录、UAC、验证码和锁屏。
