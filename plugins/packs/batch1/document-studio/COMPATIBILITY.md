# 兼容矩阵

| 能力 | Linux x86_64 / Python 3.12.3 | Windows x64 | 毛球 SDK v1 |
| --- | --- | --- | --- |
| Skill 清单/导入/释放 | 统一隔离宿主验收，见批次报告 | 标准文本格式；实机未测 | B；manifest 只声明 `skills` |
| PDF 页操作/批注/核验 | 真文件测试通过 | wheel 存在，实机未测 | C；未注册工具 |
| DOCX 模板/表格/局部修订 | 真文件重开验证通过 | wheel 存在，Word 排版未测 | C |
| XLSX 样式/公式/表格 | 真文件重开验证通过；不自行求值 | wheel 存在，Excel 函数/版式未测 | C |
| PPTX 生成与局部编辑 | 真文件重开验证通过 | wheel 存在，PowerPoint 母版/动画未测 | C |
| LibreOffice Office → PDF | 24.2.7.2 对 DOCX/XLSX/PPTX 实测通过 | 未测 | C |
| Poppler PDF → PNG | 24.02.0 实测，通过 PNG 解码/尺寸核验 | 可执行文件来源与运行未测 | C |
| Pandoc / MarkItDown | 未安装；缺依赖提示通过，成功路径未测 | 未测 | C |
| Tesseract OCR | 未安装；缺依赖提示通过，精度未测 | 未测 | C |
| 子进程取消/超时/输出限量 | 真进程及 POSIX `waitid(...WNOWAIT)` 进程组回收测试通过 | `taskkill /T` 路径未测，且未使用 Windows Job Object | C |
| 来源/附件/版本登记 | 仅返回真实、明确未登记的哈希清单 | 同左 | 缺受控句柄与 deliverable 桥 |

Python 3.10/3.11/3.13 及 macOS 未测试。Python 3.12 为本次重建基线；不以各库最低 Python 声明代替整包运行证据。Node 不属于后端运行时；B 类导入遵循宿主 Node 要求。

没有实现 OS 安全沙箱、生产目录权限代理、OCR 模型/语言包安装、任意 PDF 版式编辑或通用 Office 自动化。格式读写成功不代表任意 Office 文档的渲染保真度；Windows GUI、Word/Excel/PowerPoint、打印与辅助功能仍需实机验收。
