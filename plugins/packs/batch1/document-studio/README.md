# Document Studio / 文档交付工作台

版本 1.0.0，MaoQiu `hostApi: 1`，参考宿主提交 `3331b3257d2a99457f68184b6cbeac0baf7dc1e4`。

本包可以作为 **B 类 Skill 包导入**。高级格式功能是 **C 类独立可测试后端**，没有注册成宿主工具。当前没有 A 类模块，也没有附件、交付物或生产权限桥接。

| 模块 | 状态 | 实际能力 |
| --- | --- | --- |
| 标准文档 Skill | B | 使用现有 `document_read` / `document_convert` / `deliverable_create` / `deliverable_update` / `deliverable_verify`；写作、学术报告、演示、表格工作流 |
| PDF | C | 页提取、合并、拆分、文字批注、文本/页数/批注/哈希核验；拒绝加密与主动内容 |
| DOCX | C | 正文与表格内模板替换、跨 run 局部修订，保留替换外的 run 样式；重开核验 |
| XLSX | C | 单元格值、内置公式字符串、数字格式、粗体、表格新建/范围维护；结构核验；不自行求值 |
| PPTX | C | 真实标题/正文演示文稿生成、已有标题/正文占位符局部编辑、文字与页数核验 |
| Office 渲染 | C | 可选 LibreOffice DOCX/XLSX/PPTX → PDF；Linux 已实测；Windows 未测 |
| PDF 预览 | C | 可选 Poppler `pdftoppm` 页级 PNG；Linux 已实测 |
| Markdown/HTML/EPUB | C | Pandoc `--sandbox` 固定参数转换；依赖缺失路径已测，成功转换未测 |
| Markdown 提取 | C | 可选 MarkItDown CLI；依赖缺失路径已测，成功提取未测 |
| OCR | C | PDF 先预览成 PNG，再用可选 Tesseract CLI；缺依赖已测，OCR 精度未测 |
| 来源清单 | C | `delivery_manifest` 返回真实路径、SHA-256、结构及 `not-registered` 状态；不伪造宿主 ID |

## 安装边界

`plugin.json` 在包根，只有 `skills` 能力。以后由所有者导入、审查并启用时，宿主仅加载 Skill；**不会执行 pip、安装依赖或启动后端**。此次交付不安装到毛球项目。单包不依赖其他五包。

后端需要独立 Python 3.12 环境。不要在宿主目录安装环境。以下示例假设当前目录为本包：

```bash
python3 -m venv /your/isolated-workbench/doc-env
/your/isolated-workbench/doc-env/bin/python -m pip install --only-binary=:all: --require-hashes -r requirements.lock
```

Windows x64 使用 `python -m venv C:\YourWorkbench\doc-env` 及 `C:\YourWorkbench\doc-env\Scripts\python.exe`；wheel 可用性已核查，Windows 实机尚未验证。第三方转换器需所有者另行从官方来源准备；本包不自动下载安装。

## 独立运行

所有文件名均为显式授权根目录内的相对 POSIX 路径；输出目录必须已经存在。写出必须带 `--write`，已有文件永不覆盖。CLI stdin 接受一个 JSON 对象；成功退出 0，清晰错误退出 2。SIGINT/SIGTERM 请求取消。

```bash
printf '%s' '{"source":"input.pdf","output":"page.pdf","pages":[2]}' | python src/document_studio.py --root /your/isolated-workbench/data --write pdf_extract
printf '%s' '{"source":"template.docx","output":"report.docx","replacements":{"{{name}}":"MaoQiu"}}' | python src/document_studio.py --root /your/isolated-workbench/data --write docx_template
printf '%s' '{"output":"slides.pptx","slides":[{"title":"Result","body":"Actual evidence"}]}' | python src/document_studio.py --root /your/isolated-workbench/data --write pptx_create
printf '%s' '{"source":"slides.pptx","output":"slides.pdf","engine":"libreoffice"}' | python src/document_studio.py --root /your/isolated-workbench/data --write convert
printf '%s' '{"source":"report.docx"}' | python src/document_studio.py --root /your/isolated-workbench/data verify
```

完整操作名和 Python 函数参数以 `src/document_studio.py` 的 `OPERATIONS` 与函数签名为准；CLI `--help` 列出真实操作。没有通用 shell、任意 Python 或开放转换器参数入口。生成可复现样例：

```bash
python examples/generate.py --root /your/isolated-workbench/new-output-directory
python -m unittest discover -s tests -v
```

`examples/output/` 是本次真实生成并重开核验的 DOCX/XLSX/PPTX/PDF/PNG 和来源清单，不包含真实用户数据。

## 边界与缺口

- C 后端只服务显式传入的测试根目录，不读取宿主数据库、配置、权限或密钥。根目录 grant 是独立程序调用参数，**不是毛球授权接口**。未来接入需要受控附件读写句柄、输出登记与版本、长任务/取消及渲染依赖服务；不得把路径参数直接搬进 SDK 工具以绕过这些缺口。
- 输入和转换器生成的中间/最终文件最大 32 MiB；OCR 图像不超过 50 megapixels；Office ZIP 最多 2000 个条目、总展开 64 MiB、单条目 16 MiB、压缩比 200；PDF 最多 1000 页。拒绝路径穿越、符号链接/junction、宏、ActiveX、嵌入对象、外部关系和执行/联网公式。XML 经编码感知的 Expat 阶段拒绝 DTD/实体；主动内容同时检查文件名、ContentType 和 Relationship Type；Word 简单字段的 `instr` 属性与复杂字段的 `instrText` 均检查。转换不启用宏或插件，不接受任意 filters/命令参数。
- Scope 是应用层边界，不能抵御同一 OS 用户并发恶意更换目录的全部竞争条件；处理真正恶意文档需隔离账号/容器。转换器不是安全沙箱。这里没有增建生产授权系统。
- DOCX 不承诺修订页眉页脚、文本框、内容控件或嵌入对象；PPTX 不承诺任意母版、动画、图形和复杂图表无损编辑；PDF 不承诺任意排版编辑。XLSX 保存公式不会计算，Linux 渲染不能证明 Excel 函数兼容性。
- 所有纯库操作采用阶段/逐页合作取消；库内部单次解析无法强制中断。外部转换进程有超时、标准输出上限、生成文件大小上限和取消回收；POSIX 对父进程提前退出且子进程忽略 SIGTERM 的场景已有真实回归，Windows `taskkill /T` 路径须实机验证。

测试证据见 `TEST_REPORT.md`、`evidence/`；兼容与许可分别见 `COMPATIBILITY.md`、`DEPENDENCIES.md`、`THIRD_PARTY_NOTICES.md`。
