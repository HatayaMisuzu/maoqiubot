# 锁定依赖与准备

A 入口：仅 ESM 和 Node 标准内建；最低 Node 22.18.0（宿主基线要求），开发实测 Node 24.22.1。不访问本机文件、网络、环境或子进程，无 npm 依赖，无安装脚本。

C 后端：Python CPython **3.12.3** 为本次已测试解释器；最低 3.12（Windows junction 检查依赖 Path.is_junction）。只用 stdlib pathlib/os/stat/hashlib/zipfile/shutil/threading/json 等。锁定复现实验使用 `python3 --version` 输出 3.12.3；生产部署前应选发行商仍支持且已修补的 3.12+ 解释器，变更版本后重跑本包测试。ZIP 不附解释器，不调用 pip，`requirements.txt` 明确无第三方包。

明确受信的准备流程：所有者从 https://www.python.org/downloads/ 或操作系统包管理器准备受支持 Python；核对发行商签名/校验和。在 Windows 使用 `py -3.12 -B backend/file_workbench.py ...`。后续桥接应先检测 `sys.version_info >= (3,12)`，缺失时返回 `DEPENDENCY_MISSING: Python >=3.12 required`；本包提供 `backend/check-dependency.mjs` 可先行检测，不会自动安装。

上游选型：SDK A 使用 Node 标准库；文件和压缩 C 使用 CPython stdlib，避免另起 MCP filesystem 权限体系和打包原生大依赖。已有宿主 ripgrep/fflate 不从内部路径导入、不再分发，未被本包 C 使用。

维护状态、版本与漏洞查询的真实结果见 `upstream-evidence.json`。查询是时间点快照；没有第三方 pip/npm 依赖不等于操作系统和解释器没有漏洞。CPython 3.12.3 是环境解释器，不能宣称当前已修补全部 CPython CVE。更新解释器由所有者受信安装流程处理。
