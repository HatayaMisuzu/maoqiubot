# 锁定依赖与上游复核

A 和进程后端只用 Node 标准库，无 npm 运行依赖，无安装脚本。测试 Node 24.22.1；SDK 最低按宿主 Node >=22.18.0。Windows 进程树回收使用系统 taskkill.exe；Linux 使用独立进程组 SIGKILL。没有塞入 node-pty/psutil，系统摘要由 node:os、授权磁盘摘要由 fs.statfs 完成。

可选 UIA Python 依赖在 requirements-windows.lock 精确版本和 SHA-256 锁定全部直接/传递 distribution；只在 win32 安装：pywinauto 0.6.9、Pillow 13.0.0、comtypes 1.5.0、pywin32 312、six 1.17.0。PyPI 返回版本及下载摘要留 evidence/pypi-security.json；不是从记忆猜测版本。目标 Python 3.12 x64；可选依赖未在此 Linux 环境安装或执行，Windows wheel 安装与 UIA 实机待验收。

维护：agent-reach GitHub 读取 pywinauto 官方仓库，结果保存在 evidence/pywinauto-github.json，可见 archived、pushed_at 和 BSD-3-Clause 许可证；PyPI 仍提供上述发行版。上游版本冻结只说明本包选定版本，后续升级需重新测试。

漏洞：独立审计重新查询 OSV querybatch；2026-12-04 对上述五个 Windows 精确版本均未返回公告，原始请求/响应见 `evidence/osv-audit-2026-12-04.json`。此前 OSV 查询曾超时（`evidence/pypi-security.json`），本次成功查询替代该缺口，但零条目只是该时点数据库结果，并非无漏洞认证。没有完成 OSV 全库、Node 或 Windows 本机 CVE 审计。Windows 部署前必须复查当前公告，不因未查询到公告放宽授权。

再分发：本 ZIP 不含第三方库、wheel、Node/Python 环境或系统二进制。源码为本包 MIT；外部库的许可证及义务见 THIRD_PARTY_NOTICES.md。宿主不会执行 pip/npm 安装脚本。
