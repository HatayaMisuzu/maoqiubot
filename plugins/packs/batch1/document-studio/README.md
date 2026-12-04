# Document Studio 1.0.1 / 文档交付工作台

此版本从纯 Skill 包升级为 Skill + 发行版受审查的受控后端。宿主以真实 principal、项目、目录授权、当前摘要与取消信号执行固定格式操作，并核验和登记实际附件。原独立程序仍可单独测试；不能用其命令行参数代替宿主授权。

| 能力 | 原入口 | 当前宿主直接工具或复用路径 |
| --- | --- | --- |
| PDF/DOCX/XLSX/PPTX 文本与结构回读 | 独立 Python | `document_studio__inspect_document` |
| DOCX 模板局部替换、XLSX 单元格、PPTX 标题正文、PDF 页操作/批注 | 独立 Python | `document_studio__edit_document`，另存不覆盖，重新打开核验 |
| 真实 PPTX 标题正文生成 | 独立 Python | `document_studio__create_slides` |
| DOCX/XLSX/PDF 生成、交付物版本与资料入库 | 既有宿主工具/Skill | `deliverable_create/update/verify`、`document_read/convert`、毛球之家资料工具；不重复实现 |
| Office/Pandoc/MarkItDown 转换、PDF 页预览 | 可选独立转换器 | `document_studio__convert_document`，缺依赖明确失败，不自动下载 |
| OCR | 独立后端可选功能 | 暂未注册受控 OCR 工具；语言包与精度未验收 |

由所有者创建独立 Python 3.12+ 环境，用 `pip install --only-binary=:all: --require-hashes -r requirements.lock` 安装，再把插件配置 `pythonExecutable` 设置为解释器绝对路径。常规工具不会自动安装依赖。转换还需对应 LibreOffice、Pandoc、MarkItDown 或 Poppler CLI。无系统 Office/渲染器时，格式结构通过不代表版式保真。

读取参数使用 `readRoot` 和相对 `source`；输出另外使用 `writeRoot` 和不存在的 `output`。读写根独立检查，不借写权限读取原文件。示例：

```json
{"operation":"docx_template","readRoot":0,"writeRoot":0,"source":"template.docx","output":"report.docx","replacements":{"{{name}}":"MaoQiu"}}
```

PPTX 示例：`{"writeRoot":0,"output":"slides.pptx","slides":[{"title":"Evidence","body":"A=32; B=20"}]}`。工具只接受列举的格式操作，不接受命令、代码、任意转换参数。结果含真实结构核验和附件 ID，可下载回读。新文件生成受既有高自主 routineWrites 和明确 writeRoots 控制；局部修订也始终另存。后台当前可授权结构读取，交互式转换/写入仍受其审批边界控制。

输入及转换中间文件有大小、ZIP 展开与主动内容限制；拒绝宏、外部关系、DTD、执行/联网公式、路径逃逸、链接与原件覆盖。文件模型不是 OS 恶意代码隔离，不保证任意母版、动画、图表、域、内容控件或复杂排版无损编辑。XLSX 不自行计算公式。宿主取消会回收受控进程并清理未登记新文件；不能声称任意崩溃都恢复全部第三方元数据。

本轮 Windows Node 22.22.3 / Python 3.13 已经真实主聊生成四种格式、重开、检查 PDF 页数、局部修订 DOCX/XLSX/PPTX并下载附件，见 `test/v19-python-backends.test.mjs`。历史 Linux 独立后端与可选转换测试见 TEST_REPORT.md；Windows Office GUI、OCR 精度、完整渲染保真尚未验证。安装、信任、启用、停用、卸载和上一版本回退均沿用现有插件管理器；升级重审新摘要，不扩大旧授权。
