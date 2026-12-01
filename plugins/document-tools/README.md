# 本地资料工具

工作台在本机读取资料和检索文件。外部依赖安装完成后，扩展页会显示检测到的版本与路径。项目交付物可预览当前内容和历史版本，下载指定版本，并将历史版本恢复为新的当前版本。

| 依赖 | 固定版本及许可 | 工作台入口 |
| --- | --- | --- |
| [MarkItDown](https://github.com/microsoft/markitdown) | 0.1.9，MIT | `document_read` 读取 PDF、DOCX、PPTX、XLSX、本地 HTML 和普通文本 |
| [ripgrep](https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0) | 16.0.0，MIT 或 Unlicense | `local_files_search` 返回路径、行号及可选相邻行 |
| [Pandoc](https://github.com/jgm/pandoc/releases/tag/3.14) | 3.14，GPL-2.0-or-later | `document_convert` 将 Markdown 转为 DOCX、PPTX 或 HTML，并支持 DOCX 转回 Markdown |
| [LibreOffice](https://www.libreoffice.org/download/download-libreoffice/) | 外部安装，MPL-2.0 | 安装 LibreOffice 和 MarkItDown 后，`document_convert` 可将 DOCX、XLSX、PPTX 渲染并独立回读 PDF |

## 安装位置

在 Windows x64 上用 PowerShell 运行安装脚本，将路径替换为工作台实际数据目录下的 `document-tools`。MarkItDown 的锁定环境需要 64 位 Python 3.13。Pandoc 和 ripgrep 的发行压缩包会与固定 SHA-256 比对，Python 依赖从 PyPI 下载到独立虚拟环境。

~~~powershell
.\plugins\document-tools\install.ps1 -InstallRoot 'D:\工作台数据\document-tools' -Tool all
.\plugins\document-tools\install.ps1 -InstallRoot 'D:\工作台数据\document-tools' -Action Check
.\plugins\document-tools\install.ps1 -InstallRoot 'D:\工作台数据\document-tools' -Tool ripgrep -Action Uninstall
~~~

Windows 成品中的脚本位于 `resources\app\plugins\document-tools\install.ps1`。`-Tool` 可指定 `markitdown`、`pandoc` 或 `ripgrep`。`-PythonPath` 可指定 Python 的绝对路径。卸载会在同一目录下以归档名称保留指定工具，便于回退。

工作台依次探测管理员显式指定的可执行文件、数据目录里的安装、开发构建目录以及系统路径中的 Pandoc、ripgrep、LibreOffice。显式配置为 `MAOQIU_MARKITDOWN_EXECUTABLE`、`MAOQIU_RIPGREP_EXECUTABLE`、`MAOQIU_PANDOC_EXECUTABLE`、`MAOQIU_LIBREOFFICE_EXECUTABLE`，均填写绝对路径。MarkItDown 填写虚拟环境的 Python，LibreOffice 填写 Windows 的 `soffice.com` 或其他平台的 `soffice`。调整这些环境变量后重启工作台。

## 使用

- 资料提取可指定当前授权附件、交付物，或资料目录编号和相对路径。长文本用 `nextOffset` 继续读取。PDF 提取包含实际页数，遇到纯图像 PDF 会显示需要 OCR。
- 将 Markdown 或办公文件存为项目交付物后，在预览中选择“转换”，输出会生成独立交付物。Markdown、DOCX、原生 PDF 的结构化正文及 XLSX 数据单元格支持新版本编辑。
- 毛球调用 `deliverable_update` 时，定位到唯一的正文片段可提交 `patches: [{find, replace}]`。工作表可提交 `patches: [{sheet, row, column, value}]`。行列从 1 起，工作表数据行从第一条记录算起。编辑和恢复都应带当前 `expectedVersion`。
- `local_files_search` 支持 `mode` 为 `filename`、`content` 或 `both`。正则与忽略规则由 ripgrep 处理。缺少 ripgrep 时内置搜索继续提供文件名或固定文本匹配。

原生 PDF 生成使用内置渲染器。LibreOffice 安装由本机所有者通过官方发行渠道管理。旧交付物会保留可验证的附件版本，新增编辑从包含结构化源的版本起生效。 [LibreOffice 无界面参数](https://help.libreoffice.org/latest/en-GB/text/shared/guide/start_parameters.html)
