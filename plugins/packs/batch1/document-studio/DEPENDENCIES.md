# 锁定依赖与选型核查

核查时间 2026-12-04；实际测试 Python 3.12.3 / Linux x86_64。`requirements.lock` 固定全部 9 项直接/传递依赖，并列出 PyPI 上该版本全部 wheel 的 SHA-256；只接受 wheel，不执行 sdist 构建或安装脚本。环境与 wheel 不随 ZIP 再分发。锁文件支持不同平台选择匹配 wheel，**不等于已经在 Windows 运行过**。

| 依赖 | 精确版本 | 上游发布记录 | 许可证 | Windows x64 wheel |
| --- | --- | --- | --- | --- |
| pypdf | 7.2.0 | 2026-11-26 | BSD-3-Clause | 通用 wheel |
| python-docx | 1.2.0 | 2025-06-16 | MIT | 通用 wheel |
| openpyxl | 3.1.5 | 2024-06-28 | MIT | 通用 wheel |
| python-pptx | 1.0.2 | 2024-08-07 | MIT | 通用 wheel |
| lxml | 6.2.1 | 2026-11-30 | BSD-3-Clause，wheel 内另有本机库声明 | 有 |
| Pillow | 13.0.0 | 2026-10-16 | MIT-CMU，wheel 内另有图像库声明 | 有 |
| XlsxWriter | 3.3.5 | 2026-11-29 | BSD-2-Clause | 通用 wheel |
| typing_extensions | 4.16.0 | 2026-07-02 | PSF-2.0 | 通用 wheel |
| et_xmlfile | 2.0.0 | 2024-10-25 | MIT | 通用 wheel |

采用成熟格式库以避免重写 OOXML/PDF 引擎。发布日期来自实际 PyPI JSON；openpyxl/python-pptx 的较慢发布节奏需要后续继续关注，不能仅凭历史成熟度断言持续维护。项目地址与原始许可字段保存在 `evidence/*-locked.json`，文件哈希和 Windows wheel 清单也在其中。主要上游：

- https://github.com/py-pdf/pypdf
- https://github.com/python-openxml/python-docx
- https://foss.heptapod.net/openpyxl/openpyxl
- https://github.com/scanny/python-pptx

安全核查：对全部锁定版本实际读取 `https://pypi.org/pypi/<name>/<version>/json`，当时 `vulnerabilities` 字段均为空。审计复核时对锁文件中的 9 个精确版本执行 OSV `querybatch`，成功收到 9 条空结果（未返回公告）；原始查询与结果保存在 `evidence/osv-audit.json`。两个数据源的空结果都不是无漏洞保证，也不保证公告覆盖完整或未来状态。宏/外链/ZIP 展开检查降低本包实际处理范围，不替代上游补丁与 OS 隔离。

可选 CLI 不打入包，不通过宿主安装脚本下载：

| CLI | 本机实际版本/状态 | 用途与许可 | 锁定范围 |
| --- | --- | --- | --- |
| LibreOffice | 24.2.7.2 `420(Build:2)`，实际渲染通过 | Office → PDF；MPL-2.0 / LGPL-3.0+ 及第三方组件，https://www.libreoffice.org/about-us/licenses/ | 本次实测版本固定记录；未提供跨平台二进制安装锁 |
| Poppler `pdftoppm` | 24.02.0；系统包 `24.02.0-1ubuntu9.11+hatch3` | PDF → PNG；GPL-2.0+，https://poppler.freedesktop.org/ | 本次实测系统包版本；Windows 分发需另审查来源 |
| Pandoc | 未安装 | Markdown/HTML/EPUB/DOCX；GPL-2.0-or-later，https://pandoc.org/ | 非已验证运行时；未锁定/未安装，启用前复核官方版本与 `--sandbox` 行为 |
| MarkItDown | 未安装 | 文档 → Markdown；MIT，https://github.com/microsoft/markitdown | 非已验证运行时；未锁定/未安装，缺依赖路径已验证 |
| Tesseract | 未安装 | 图片 OCR；Apache-2.0，https://github.com/tesseract-ocr/tesseract | 非已验证运行时；语言数据另行审查安装，缺依赖路径已验证 |

转换器由现有系统提供，未对其全部原生依赖做漏洞审计，不能称为安全认证过的生产渲染栈。取消和数据目录管理适配不提供网络级沙箱；仅在隔离工作台运行。此处对未锁定的可选 CLI 明确保留未验证状态，不把安装说明当作成功测试。

重建环境命令（路径自行指定到工作区内）：

```bash
python3 -m venv /your/workbench/doc-env
/your/workbench/doc-env/bin/python -m pip install --only-binary=:all: --require-hashes -r requirements.lock
```
