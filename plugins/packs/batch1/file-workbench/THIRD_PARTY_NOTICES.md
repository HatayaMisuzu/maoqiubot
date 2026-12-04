# 第三方声明

本ZIP中的适配器和Skill为本批原创MIT代码/文档。没有复制毛球宿主源码，没有分发Python解释器、标准库源码、MCP filesystem、ripgrep、fflate或原生模块。

运行时使用CPython标准库（Python Software Foundation及历史权利人，PSF License Version 2及Python发行版附带的历史许可）。官方许可原文：https://github.com/python/cpython/blob/v3.12.3/LICENSE 。用户独立安装Python；若未来再分发解释器或stdlib，应完整遵循其许可、版权及第三方声明，不能只附本文件。

A依赖宿主的Node运行时（Node.js contributors，MIT及发行版中的第三方许可）；本包不再分发Node。官方许可：https://github.com/nodejs/node/blob/v24.22.1/LICENSE 。

审计参考但无代码/二进制再分发：MCP filesystem（https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem）、ripgrep（https://github.com/BurntSushi/ripgrep）。本包不另起文件服务，不假设这些工具构成操作系统沙箱。

上游事实及安全查询快照在 `upstream-evidence.json`，不代表安全保证或上游背书。
