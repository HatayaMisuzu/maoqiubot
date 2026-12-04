---
name: local-workbench
description: 查询本机系统摘要、定位已授权桌面窗口与文件，或规划需要宿主授权桥接的进程和 Windows UIA 操作。
license: MIT
metadata:
  compatibility: 毛球 hostApi=1；终端及 UIA 独立后端未接入，不能在聊天中直接调用。
---

系统诊断先调用 `local_workbench__system_summary`。输出只有系统、CPU、内存及 uptime；磁盘、进程与文件路径不在此 A 工具权限中。

定位可见应用用已有 `desktop_windows_list`，打开或定位文件用 `local_files_open` / `local_files_reveal`，沿用工具要求的目录授权和确认。Windows 之外窗口列表的“不支持”不能解读为没有运行应用。

本包不注册 shell、终端、UIA 或截图工具。遇到命令/GUI 需求，先判断既有桌面连接器或已授权外接 Agent 是否能完成；缺能力时说明需要宿主本机命令/GUI 授权桥。不要通过插件配置、自报路径授权或内部 RPC 取得执行权限。

后续桥接时，GUI 与终端分别取得授权。固定命令配方必须包含完整 executable、args、cwd；长任务保留真实句柄，读有限日志，结束/取消后释放。恢复回执不是恢复正在运行的进程。GUI 只操作当前解锁交互会话中明确授权的 PID/动作；用户自行处理登录、UAC、验证码、锁屏。截图需受控附件登记后才能当作聊天附件返回，不能虚构附件 ID。
