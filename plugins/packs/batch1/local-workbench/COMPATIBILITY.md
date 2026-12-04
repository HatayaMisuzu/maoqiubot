# 兼容矩阵

| 模块 | Linux x64 本次 | Windows x64 | macOS |
| --- | --- | --- | --- |
| SDK hostApi=1 ESM + Skill | Node 24.22.1 实测；隔离宿主验收由总验收报告补充 | Node >=22.18 按接口兼容，未实机 | 未实机 |
| 系统/CPU/内存摘要 | 实际结果通过 | Node os 支持，未实机 | Node os 支持，未实机 |
| 固定配方进程/日志/取消/磁盘 | 真实执行与进程树回收通过 | child_process + taskkill.exe；未实机 | POSIX 进程组路径未实机 |
| Windows UIA/截图 | 真实 PLATFORM_UNAVAILABLE 拒绝通过 | Python 3.12 x64 + 可选锁定依赖；所有 GUI 动作未实机 | 明确不可用 |
| PTY/持久会话/附件登记 | 未实现，C 缺口 | 未实现 | 未实现 |

宿主缺口：ToolContext 没有本机文件/命令授权、GUI 交互会话授权、托管进程/任务、附件登记接口。risk 只有 read/confirm，不能代替授权根或进程所有权；后台任意工具的可用性不在本包承诺范围。C 后端未接进 A 入口。

Windows 实机验收清单：标准权限用户已解锁桌面、Notepad 独立测试 PID、UIA tree、聚焦/关闭、Edit 字面填写、密码控件拒绝、截屏不覆盖/路径拒绝、缺依赖、UAC/锁屏不可用、应用退出和 taskkill 进程树清理。所有项目目前未跑，不宣称通过。
